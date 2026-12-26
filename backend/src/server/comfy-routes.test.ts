import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";

import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import type { Stores } from "../stores/types.js";
import type { ResolvedConfig } from "../config.js";
import { registerComfyRoutes } from "./comfy-routes.js";

async function start(t: test.TestContext, app: ReturnType<typeof express>) {
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("retired ComfyUI configuration and model routes explain the move without touching the engine", async (t) => {
    const app = express();
    let discovers = 0;
    registerComfyRoutes({ app, stores: {} as Stores, config: {} as ResolvedConfig }, { resolveEngine: () => { discovers++; return []; } });
    const base = await start(t, app);
    const cases = [["/comfy/models", "GET"], ["/comfy/config", "PUT"], ["/comfy/presets", "GET"], ["/comfy/tasks", "POST"]] as const;
    for (const [route, method] of cases) {
        const response = await fetch(base + route, { method });
        assert.equal(response.status, 410);
        assert.equal((await response.json()).code, "COMFY_CONSOLE_MOVED");
    }
    assert.equal(discovers, 0);
});

test("ComfyUI status and config use the same resolved channel per request and recover after engine failures", async (t) => {
    let requests = 0, available = false, executorReady = false;
    const fixture = createServer((req, res) => {
        requests++;
        res.setHeader("content-type", "application/json");
        if (req.url === "/system_stats") {
            res.statusCode = executorReady ? 200 : 503;
            res.end(JSON.stringify(executorReady ? { system: {}, devices: [] } : {}));
            return;
        }
        res.statusCode = available ? 200 : 503;
        res.end(JSON.stringify({ comfyui: `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/` }));
    });
    fixture.listen(0, "127.0.0.1"); await once(fixture, "listening");
    t.after(() => { fixture.closeAllConnections(); return new Promise<void>(resolve => fixture.close(() => resolve())); });
    const engine = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    let lookups = 0;
    const app = express();
    registerComfyRoutes({ app, stores: {} as Stores, config: {} as ResolvedConfig }, { resolveEngine: () => { lookups++; return [{ baseUrl: engine }]; } });
    const base = await start(t, app);
    assert.equal((await (await fetch(base + "/comfy/status")).json()).connected, false);
    available = true;
    const offline = await (await fetch(base + "/comfy/status")).json();
    assert.equal(offline.engineConnected, true);
    assert.equal(offline.connected, false);
    assert.equal(offline.failedStage, "executor_probe");
    assert.equal(offline.httpStatus, 503);
    assert.ok(Number.isFinite(Date.parse(offline.checkedAt)));
    executorReady = true;
    const online = await (await fetch(base + "/comfy/status")).json();
    assert.equal(online.connected, true);
    assert.equal(online.failedStage, null);
    assert.equal(online.url, engine);
    const config = await (await fetch(base + "/comfy/config")).json();
    assert.equal(config.engine, engine);
    assert.equal(config.url, engine);
    assert.equal(lookups, 4);
    assert.equal(requests, 9);
});

/**
 * 这条路由原先只把画布任务标成 cancelled，不转发引擎、不中断 ComfyUI——
 * 调用方拿到「已取消」，显卡照旧满载。现在统一回 410，并且绝不碰任务状态。
 */
test("comfy/tasks/:id/cancel 已下线：回 410，不再把任务标成已取消", async () => {
    const cancelled: string[] = [];
    const stores = {
        tasks: {
            cancel: (id: string) => {
                cancelled.push(id);
                return { id, status: "cancelled" };
            },
        },
    } as unknown as Stores;
    const app = express();
    app.use(express.json());
    registerComfyRoutes({ app, stores, config: { url: "", token: "", port: 0, origins: [] } as ResolvedConfig });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
        const res = await fetch(`${base}/comfy/tasks/t1/cancel`, { method: "POST" });
        assert.equal(res.status, 410);
        const body = await res.json() as { ok: boolean; code: string; error: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, "COMFY_CONSOLE_MOVED");
        assert.match(body.error, /v1\/tasks/, "要给出引擎侧的取消入口");
        assert.deepEqual(cancelled, [], "取消已下线，不得再改画布任务状态");
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("Comfy status verifies the exact saved or default Tela route without starting it", async t => {
    const engine = express();
    let phase = "offline", onDemand: boolean | undefined = true, configured = true, generationEnabled = true;
    let checkpoint: string | undefined = "checked-model";
    let controlsStatus = 200, comfyOnline = false;
    const probes: string[] = [];
    engine.use((req, res, next) => {
        probes.push(`${req.method} ${req.path}`);
        if (req.method !== "GET") return void res.sendStatus(405);
        next();
    });
    engine.get("/health", (_req, res) => res.json({ comfyui: engineUrl, service: "comfyui2api" }));
    engine.get("/system_stats", (_req, res) => res.status(comfyOnline ? 200 : 503).json({ system: {}, devices: [] }));
    engine.get("/v1/models/:model", (req, res) => {
        assert.equal(req.headers.authorization, "Bearer fixture");
        const id = req.params.model;
        if (id === "missing") return void res.sendStatus(404);
        res.json({ id, ...(id === "converted-clip" ? { capability: "video", driver: "tela", source_workflow: "old", checkpoint } : {}) });
    });
    engine.get("/api/local-engines", (req, res) => {
        assert.equal(req.headers.authorization, "Bearer fixture");
        res.status(controlsStatus).json({ data: [{ driver: "tela", phase, configured, onDemand, generationEnabled, profile: { secret: "do not return" } }] });
    });
    const engineUrl = await start(t, engine);
    const stats = express();
    stats.use(express.json());
    stats.get("/health", (_req, res) => res.json({ ok: true, protocolVersion: 1 }));
    stats.get("/plugins/mcp", (_req, res) => res.json({ declarations: [{ id: "minimax-h3", enabled: true, version: KNOWN_FIRST_PARTY["minimax-h3"].version, tools: [] }] }));
    stats.get("/tasks", (_req, res) => res.json({ tasks: [] }));
    stats.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    let defaultModel = "engine-fixture::comfy-workflow";
    const stores = {
        settings: { get: (key: string) => key === "ai.config" ? {
            videoModel: defaultModel,
            channels: [{ id: "engine-fixture", kind: "engine", baseUrl: engineUrl, apiKey: "fixture", models: [
                { name: "comfy-workflow" }, { name: "saved-alias", engineModel: "converted-clip" }, { name: "missing" },
            ] }],
        } : null },
        projects: { get: () => ({ id: "p", revision: 1, nodes: [{ id: "n", type: "minimax-h3:video", metadata: { segments: [{
            id: "c", productionClipProjection: { targetId: "formal" }, selectedVideoModelEnabled: true, selectedVideoModel: "engine-fixture::saved-alias",
        }] } }] }) },
    } as unknown as Stores;
    let otherEngineLookups = 0;
    registerComfyRoutes({ app: stats, stores, config: {} as ResolvedConfig }, { resolveEngine: () => { otherEngineLookups++; return [{ baseUrl: engineUrl }]; } });
    stats.get("/canvas/projects/:id", (req, res) => res.json({ ok: true, project: stores.projects.get(req.params.id) }));
    stats.get("/canvas/projects/:id/h3-context", (req, res) => res.json({ ok: true, project: stores.projects.get(req.params.id) }));
    const base = await start(t, stats);
    const routes = registerBackendMcpHttpRoutes(stats, { url: base, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "status-acceptance", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp?profile=h3")));
    const tool = (await client.listTools()).tools.find(row => row.name === "h3_status");
    assert.ok(tool, "h3_status is present in the actual HTTP MCP catalogue");
    const readMcp = async (args: Record<string, unknown>) => {
        const reply = await client.callTool({ name: "h3_status", arguments: args });
        assert.notEqual(reply.isError, true);
        return JSON.parse((reply.content as Array<{ text: string }>)[0].text);
    };
    const read = async (scope = true) => fetch(base + "/comfy/status?h3=1" + (scope ? "&projectId=p&nodeId=n&segmentId=c" : "")).then(res => res.json());
    const cold = await read();
    assert.equal(cold.connected, false);
    assert.equal(cold.engineConnected, true);
    assert.equal(cold.failedStage, "executor_probe");
    assert.deepEqual(cold.h3, { model: "converted-clip", driver: "tela", phase: "offline", ready: true, state: "on_demand" });
    assert.equal(otherEngineLookups, 0, "do not consult an unrelated first healthy engine");
    assert.ok(probes.includes("GET /v1/models/converted-clip"));
    assert.ok(!JSON.stringify(cold).includes("do not return"));
    const scopedMcp = await readMcp({ projectId: "p", segmentId: "formal" });
    assert.equal(scopedMcp.ready, true);
    assert.equal(scopedMcp.executor.connected, false);
    assert.deepEqual(scopedMcp.readiness, cold.h3);
    assert.equal((await readMcp({})).ready, false);
    assert.equal((await read(false)).h3.ready, false, "the global default on the same gateway is not a Tela model");
    assert.equal((await read(false)).h3.driver, "comfyui");
    defaultModel = "engine-fixture::saved-alias";
    assert.equal((await read(false)).h3.state, "on_demand");
    defaultModel = "engine-fixture::missing";
    assert.equal((await read(false)).h3.failedStage, "executor_model");
    phase = "starting";
    assert.equal((await read()).h3.state, "on_demand");
    onDemand = undefined;
    assert.equal((await read()).h3.ready, false, "an older gateway report cannot prove on-demand activation");
    phase = "online";
    assert.equal((await read()).h3.state, "online", "an older gateway can prove an already-live worker");
    generationEnabled = false;
    assert.equal((await read()).h3.ready, false, "a live worker does not allow real generation in gateway mock mode");
    generationEnabled = true;
    phase = "offline"; onDemand = true; configured = false; comfyOnline = true;
    assert.equal((await read()).h3.ready, false, "an unrelated live ComfyUI cannot make a Tela Clip ready");
    phase = "failed"; configured = true;
    assert.equal((await read()).h3.ready, false);
    phase = "disabled"; configured = false;
    assert.equal((await read()).h3.state, "unverified", "the local control API cannot verify a remote/unconfigured worker");
    checkpoint = undefined;
    assert.equal((await read()).h3.failedStage, "executor_model_configuration");
    checkpoint = "checked-model"; controlsStatus = 403;
    assert.deepEqual((await read()).h3, { model: "converted-clip", driver: "tela", ready: false, state: "unverified", failedStage: "executor_control", httpStatus: 403 });
    assert.equal((await fetch(base + "/comfy/status?h3=1&projectId=p")).status, 400);
    assert.ok(probes.every(call => call.startsWith("GET ")));
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";

import { createServer } from "node:http";
import { once } from "node:events";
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

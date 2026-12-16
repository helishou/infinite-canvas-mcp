import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BackendDatabase } from "./db.js";
import { startServer } from "./server.js";
import { createStores } from "./stores/index.js";

test("结构化前端设置统一读写 SQLite", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "infinite-canvas-settings-"));
    const database = new BackendDatabase(path.join(dir, "runtime.sqlite"));
    const stores = createStores(database);
    stores.settings.set("frontend.settings", { locale: "zh-CN" });
    const { app, events } = startServer(database, { url: "http://127.0.0.1", token: "test-token", port: 0, origins: ["*"] }, { stores });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const request = (pathname: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${pathname}`, {
        ...init,
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json", ...init?.headers },
    });

    try {
        const initial = await request("/settings");
        assert.equal(initial.status, 200);
        assert.deepEqual((await initial.json() as { settings: unknown }).settings, { locale: "zh-CN" });

        const updated = await request("/settings/data/webdav", { method: "PUT", body: JSON.stringify({ value: { url: "https://dav.example" } }) });
        assert.equal(updated.status, 200);
        assert.deepEqual(stores.settings.get("webdav.config"), { url: "https://dav.example" });
        assert.equal(events.since().at(-1)?.entityId, "webdav.config");

        const loaded = await request("/settings/data/webdav");
        assert.deepEqual((await loaded.json() as { value: unknown }).value, { url: "https://dav.example" });

        const unknown = await request("/settings/data/unknown");
        assert.equal(unknown.status, 404);

        // 执行引擎通过 ai.config 渠道管理；旧的独立设置域不能覆盖渠道。
        const engine = { id: "engine-test", kind: "engine", baseUrl: "http://127.0.0.1:8300", apiKey: "" };
        const engineSaved = await request("/settings/ai-config", { method: "PUT", body: JSON.stringify({ config: { channels: [engine] } }) });
        assert.equal(engineSaved.status, 200);
        const engineLoaded = await request("/settings/ai-config");
        assert.deepEqual((await engineLoaded.json()).config.channels, [engine]);
        const oldSave = await request("/settings/data/engine", { method: "PUT", body: JSON.stringify({ value: { url: "unused" } }) });
        assert.equal(oldSave.status, 404);
        assert.deepEqual(stores.settings.get("ai.config"), { channels: [engine] });
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        database.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("执行引擎渠道通过实际工作流目录读取触达健康与目录接口", async (t) => {
    const http = await import("node:http");
    const { WorkflowCatalog, engineTargets } = await import("./engine-contract/workflow-catalog.js");
    const { registerWorkflowRoutes } = await import("./workflows/routes.js");
    const requests: string[] = [];
    const fake = http.createServer((req, res) => {
        requests.push(req.url || "");
        res.setHeader("content-type", "application/json");
        if (req.url === "/health") return res.end('{"ok":true}');
        if (req.url === "/api/workflows") return res.end('{"data":[{"name":"demo.json"},{"name":"other.json"}]}');
        res.statusCode = 404; res.end("{}");
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    t.after(() => { fake.closeAllConnections(); return new Promise<void>((resolve) => fake.close(() => resolve())); });
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "test-token", port: 0, origins: [] }, { stores });
    registerWorkflowRoutes(app, new WorkflowCatalog(() => engineTargets(stores.settings.get("ai.config"))));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    t.after(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const saved = await fetch(url + "/settings/ai-config", { method: "PUT", headers, body: JSON.stringify({ config: {
        channels: [{ id: "engine", kind: "engine", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` }],
    } }) });
    assert.equal(saved.status, 200);
    const listing = await fetch(url + "/api/workflows", { headers });
    assert.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).workflows.map((item: { name: string }) => item.name), ["demo.json", "other.json"]);
    assert.deepEqual(requests, ["/health", "/api/workflows"]);
});

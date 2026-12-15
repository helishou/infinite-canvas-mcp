import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";

import { WorkflowCatalog } from "../engine-contract/workflow-catalog.js";
import { registerWorkflowRoutes } from "../workflows/routes.js";

test("workflow receipts can be polled through the same canvas API after submission", async (t) => {
    const calls: Array<{ path: string; method: string; authorized: boolean; body: string }> = [];
    const listener = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk.toString();
        calls.push({ path: req.url || "", method: req.method || "", authorized: req.headers.authorization === "Bearer fixture-engine", body });
        res.setHeader("content-type", "application/json");
        if (req.url === "/health") return res.end("{}");
        if (req.method === "POST" && req.url === "/api/workflows/demo.json/run") return res.end('{"taskId":"receipt"}');
        if (req.url === "/api/tasks/receipt") return res.end('{"status":"succeeded","media":[{"url":"/media/fixture"}]}');
        res.statusCode = 404;
        res.end('{"error":"missing"}');
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    t.after(() => { listener.closeAllConnections(); return new Promise<void>((resolve) => listener.close(() => resolve())); });
    const address = listener.address() as { port: number };
    const app = express(); app.use(express.json());
    const repo = new WorkflowCatalog(() => [{ baseUrl: `http://127.0.0.1:${address.port}`, token: "fixture-engine" }]);
    registerWorkflowRoutes(app, repo);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const response = await fetch(base + "/api/workflows/demo.json/run", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields: { prompt: "draft" }, clientTaskId: "stable" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { taskId: "receipt" });
    const finished = await fetch(base + "/api/workflows/tasks/receipt");
    assert.deepEqual(await finished.json(), { status: "succeeded", media: [{ url: "/media/fixture" }] });
    assert.equal((await fetch(base + "/api/workflows/tasks/missing")).status, 404);
    assert.deepEqual(calls.map(call => call.path), ["/health", "/api/workflows/demo.json/run", "/api/tasks/receipt", "/api/tasks/missing"]);
    assert.ok(calls.slice(1).every(call => call.authorized));
    assert.deepEqual(JSON.parse(calls[1].body), { fields: { prompt: "draft" }, clientTaskId: "stable" });
});

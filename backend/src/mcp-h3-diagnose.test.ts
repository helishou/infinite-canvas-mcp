import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { registerBackendMcpHttpRoutes } from "./mcp.js";
import type { ResolvedConfig } from "./config.js";

test("旧编译诊断/刷新工具已从代码与 MCP 目录删除，调用返回未知工具", async t => {
    const backend = express();
    backend.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
    const backendServer = backend.listen(0, "127.0.0.1");
    await once(backendServer, "listening");
    t.after(() => new Promise<void>((resolve, reject) => backendServer.close(error => error ? reject(error) : resolve())));
    const backendAddress = backendServer.address();
    if (!backendAddress || typeof backendAddress === "string") throw new Error("missing backend port");

    const app = express();
    app.use(express.json());
    app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
    const routes = registerBackendMcpHttpRoutes(app, {
        url: `http://127.0.0.1:${backendAddress.port}`,
        token: "test-token",
        port: 1,
        origins: [],
        listenHost: "127.0.0.1",
    } satisfies ResolvedConfig);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await routes.closeAll();
        server.close();
        await once(server, "close");
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing mcp port");

    const client = new Client({ name: "mcp-retired-compile-tools-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp?profile=full`)));
    t.after(() => client.close());

    const listed = await client.listTools();
    const names = new Set(listed.tools.map(tool => tool.name));
    assert.equal(names.has("production_diagnose_clips"), false, "旧编译诊断工具不得出现在目录");
    assert.equal(names.has("production_get_clip_refresh"), false, "旧刷新查询工具不得出现在目录");
    assert.equal(names.has("production_diagnose_bindings"), true, "绑定诊断仍保留");

    for (const [name, args] of [
        ["production_diagnose_clips", { projectId: "p" }],
        ["production_get_clip_refresh", { kind: "episode", id: "e", operationId: "op" }],
    ] as const) {
        const outcome = await client.callTool({ name, arguments: args } as any)
            .then(value => ({ rejected: false as const, value: value as { isError?: boolean; content?: Array<{ text?: string }> } }),
                error => ({ rejected: true as const, error }));
        if (outcome.rejected) {
            assert.match(String(outcome.error?.message || outcome.error), /not found|unknown|invalid/i, `${name} 应报未知工具`);
        } else {
            assert.equal(outcome.value.isError, true, `${name} 不得被当作可用工具执行`);
            assert.match(String(outcome.value.content?.[0]?.text || ""), /not found|unknown|invalid|未找到|不存在/i, `${name} 应报未知工具`);
        }
    }
});

import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";

/**
 * loop/hermes 的 startThread 同步返回，草稿线程的整段准备可能在一个 await 都没有的情况下跑完。
 * 这条用例守的正是那段收尾：会话必须落到 ready，且 draftThreadStart 要释放，
 * 否则导演面板永远停在「正在初始化会话」，后续新建/重置也全部复用同一个过期草稿 promise。
 */
test("同步引擎新建对话会落到 ready，且草稿线程句柄会被释放", async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-draft-thread-"));
    process.env.INFINITE_CANVAS_AGENT_CONFIG_DIR = directory;
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }));
    const { HermesAgent } = await import("../agent/hermes-agent.js");
    const originalWarm = HermesAgent.prototype.warm;
    HermesAgent.prototype.warm = async () => true;
    t.after(() => { HermesAgent.prototype.warm = originalWarm; });
    const { createAgentApp } = await import("./http.js");
    const app = express();
    app.use(express.json());
    const values = new Map<string, unknown>([["ai.config", {
        textModel: "loop-local::local",
        channels: [
            { id: "loop-local", name: "自托管", kind: "agent-loop", models: [{ name: "local", capability: "text" }] },
        ],
    }]]);
    const agent = createAgentApp({ listen: false, backendUrl: "http://127.0.0.1:9", backendToken: "fixture-token", settings: { get: key => values.get(key), set: (key, value) => { values.set(key, structuredClone(value)); } } });
    app.use("/agent", agent.app);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const json = async (route: string, body?: unknown) => {
        const response = await fetch(`${url}/agent${route}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const text = await response.text();
        assert.equal(response.status, 200, `${route}: ${text}`);
        return JSON.parse(text) as any;
    };

    const first = await json("/codex/threads/new", { clientId: "panel", model: "loop-local::local" });
    assert.equal(first.conversation.status, "ready");
    assert.equal(first.conversation.threadId, first.thread.id);
    assert.equal(first.thread.source, "loop");
    assert.equal(first.workspace.activeThreadId, first.thread.id);

    const second = await json("/codex/threads/new", { clientId: "panel", model: "loop-local::local" });
    assert.notEqual(second.thread.id, first.thread.id);
    assert.equal(second.conversation.status, "ready");
});

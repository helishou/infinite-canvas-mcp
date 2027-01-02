import assert from "node:assert/strict";
import test from "node:test";

import { acquireLocalBatchHoldForTarget, acquireLocalBatchHolds, localBatchHoldTargets } from "./engine-batch-hold.js";

const aiConfig = {
    channels: [
        { id: "engine-local", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300", models: [{ name: "全能视频模型V" }] },
        { id: "remote-openai", kind: "api", apiFormat: "openai", baseUrl: "https://api.example.com/v1", models: [{ name: "cloud-model" }] },
    ],
};

test("localBatchHoldTargets resolves only loopback gateway targets and dedupes them", () => {
    assert.deepEqual(localBatchHoldTargets(aiConfig, ["engine-local::全能视频模型V", "engine-local::全能视频模型V"]), [{ baseUrl: "http://127.0.0.1:8300" }]);
    assert.deepEqual(localBatchHoldTargets(aiConfig, ["remote-openai::cloud-model", "unknown-model"]), []);
});

test("acquireLocalBatchHolds registers hold once and releases exactly once", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth?: string; localHeader?: string }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: headers.authorization, localHeader: headers["x-comfyui2api-local-engine"] });
        return new Response(JSON.stringify({ ok: true, holds: 1 }), { status: 200 });
    }) as typeof fetch;

    const release = await acquireLocalBatchHolds(aiConfig, "h3-run-1", ["engine-local::全能视频模型V"], fetchImpl);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:8300/api/local-engines/calls/batch-hold");
    assert.equal(calls[0].body.id, "h3-run-1");
    assert.equal(calls[0].localHeader, "1");

    await release();
    await release();
    assert.equal(calls.length, 2, "重复释放只发送一次释放请求");
    assert.equal(calls[1].url, "http://127.0.0.1:8300/api/local-engines/calls/batch-hold/release");
});

test("acquireLocalBatchHoldForTarget holds one explicit loopback gateway and ignores remote targets", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const remoteRelease = await acquireLocalBatchHoldForTarget({ baseUrl: "https://remote.example.com" }, "tela-continuation-trim-1", fetchImpl);
    await remoteRelease();
    assert.equal(calls.length, 0, "远端网关不接收内部持有接口");

    const release = await acquireLocalBatchHoldForTarget({ baseUrl: "http://127.0.0.1:8300" }, "tela-continuation-trim-1", fetchImpl);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:8300/api/local-engines/calls/batch-hold");
    assert.equal(calls[0].body.id, "tela-continuation-trim-1");
    await release();
    await release();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "http://127.0.0.1:8300/api/local-engines/calls/batch-hold/release");
});

test("acquireLocalBatchHolds degrades gracefully when endpoint rejects or is unreachable", async () => {
    const notSupported = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    const release404 = await acquireLocalBatchHolds(aiConfig, "h3-run-2", ["engine-local::全能视频模型V"], notSupported);
    await release404();

    const failing = (async () => { throw new Error("connection refused"); }) as typeof fetch;
    const releaseErr = await acquireLocalBatchHolds(aiConfig, "h3-run-3", ["engine-local::全能视频模型V"], failing);
    await releaseErr();
});

test("release drains an in-flight renewal and concurrent releases share the result", async () => {
    const calls: string[] = [];
    let finishRenewal!: () => void;
    let renewStarted!: () => void;
    const started = new Promise<void>(resolve => { renewStarted = resolve; });
    const pending = new Promise<void>(resolve => { finishRenewal = resolve; });
    const fetchImpl = (async (url: unknown) => {
        const route = String(url);
        calls.push(route.endsWith("/release") ? "release" : "hold");
        if (calls.length === 2) {
            renewStarted();
            await pending;
        }
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const release = await acquireLocalBatchHolds(aiConfig, "h3-run-renewal", ["engine-local::全能视频模型V"], fetchImpl, 10);
    // Keep the test alive while the unref'ed timer fires.
    const keepAlive = setTimeout(() => {}, 2000);
    try {
        await started;
        const first = release(), second = release();
        assert.equal(first, second);
        assert.deepEqual(calls, ["hold", "hold"]);
        finishRenewal();
        await first;
        assert.deepEqual(calls, ["hold", "hold", "release"]);
    } finally {
        finishRenewal();
        await release();
        clearTimeout(keepAlive);
    }
});

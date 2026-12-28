import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { submissionDecision } from "../engine-contract/submission-outcome.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";

const baseUrl = "https://engine.invalid/team", model = "ch::custom/pipe.json";
const revision = "v1:" + "1".repeat(64);
const pin = { baseUrl, model, revision };
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

for (const c of [
    { name: "legacy engine, top-level original job", body: { task_id: "original", error: { message: "busy" } }, recover: true },
    { name: "planned revision, nested receipt", pin, body: { error: { task_id: "original", workflow_revision: revision, message: "busy" } }, recover: true },
    { name: "no job ID", body: { error: { message: "busy" } } },
    { name: "conflicting job IDs", body: { task_id: "other", error: { message: "busy", task_id: "original" } } },
    { name: "no attestation of planned revision", pin, body: { task_id: "original", error: "busy" }, incomplete: true },
    { name: "automatically pinned revision mismatch", autoPin: true, body: { error: { task_id: "original", workflow_revision: "v1:" + "2".repeat(64), message: "busy" } }, incomplete: true },
]) {
    test(`POST 503: ${c.name}; no second submission`, async t => {
        const db = new BackendDatabase(":memory:"); t.after(() => db.close());
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl, apiKey: "test-no-log" }] });
        const make = () => new CanvasVideoDispatcher(stores, {} as never, {} as never);
        const dispatcher = make();
        const calls: string[] = [];
        t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
            const path = new URL(url).pathname.slice("/team".length);
            calls.push(`${init?.method || "GET"} ${path}`);
            if (path.startsWith("/v1/models/")) return Response.json({ id: "custom/pipe.json", ...((c.pin || c.autoPin) ? { workflow_revision: revision } : {}) });
            if (init?.method === "POST") return Response.json(c.body, { status: 503 });
            if (path.startsWith("/v1/video-submissions/")) return Response.json({ error: "unavailable" }, { status: 404 });
            if (path === "/v1/videos/original") return Response.json({ status: "completed", media: [{ url: baseUrl + "/media/original.mp4", mime_type: "video/mp4" }] });
            assert.equal(path, "/media/original.mp4");
            return new Response(mp4, { headers: { "content-type": "video/mp4" } });
        });
        const { taskId } = dispatcher.start({ model, prompt: "test", ...(c.pin ? { workflowRevisionPin: c.pin } : {}) });
        for (let i = 0; i < 300 && !stores.tasks.get(taskId)?.error && stores.tasks.get(taskId)?.status !== "succeeded"; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const task = stores.tasks.get(taskId)!;
        const receipt = stores.tasks.events(taskId).find(e => e.type === "engine_submitted")?.payload;
        assert.ok(!JSON.stringify(stores.tasks.events(taskId)).includes("test-no-log"));
        if (c.recover) {
            assert.equal(task.status, "succeeded", task.error);
            assert.equal(receipt?.engineTaskId, "original");
            assert.equal(receipt?.baseUrl, baseUrl);
            assert.equal(stores.media.meta(task.outputs[0]?.storageKey)?.mimeType, "video/mp4");
        } else {
            assert.equal(task.status, "failed");
            assert.equal(task.result?.engineSubmissionPending, true);
            assert.match(task.error || "", /ENGINE_VIDEO_STATUS_UNVERIFIED/);
            assert.equal(submissionDecision(task, stores.tasks.events(taskId)), "reconcile");
            if (c.incomplete) assert.equal(receipt?.engineTaskId, "original");
            else assert.equal(receipt, undefined);
            assert.throws(() => make().retry(task), /原执行引擎/);
            assert.equal(calls.some(call => call.startsWith("GET /v1/video-submissions/")), true);
        }
        assert.deepEqual(calls.filter(call => !call.startsWith("GET /v1/video-submissions/")), [
            "GET /v1/models/custom%2Fpipe.json",
            "POST /v1/videos" + ((c.pin || c.autoPin) ? "/pinned" : ""),
            ...(c.recover ? ["GET /v1/videos/original", "GET /media/original.mp4"] : []),
        ]);
    });
}

test("503 from model discovery is before submission and may be retried after correction", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
        assert.notEqual(init?.method, "POST"); calls++;
        return Response.json({ error: "discovery unavailable" }, { status: 503 });
    });
    const first = dispatcher.start({ model, prompt: "test" });
    await new Promise(resolve => setImmediate(resolve));
    const source = stores.tasks.get(first.taskId)!;
    assert.equal(source.status, "failed");
    assert.match(source.error || "", /discovery unavailable/);
    assert.equal(stores.tasks.events(source.id).some(e => e.type.startsWith("submission_")), false);
    const next = dispatcher.retry(source);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(next.id, source.id);
    assert.equal(calls, 2);
});

test("local engine startup 503 is a confirmed pre-submit failure, not an unknown submission", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let posts = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
            posts++;
            return Response.json({ error: { code: "local_engine_start_failed", message: "Tela 未启动" } }, { status: 503 });
        }
        return Response.json({ id: "custom/pipe.json" });
    });
    const first = dispatcher.start({ model, prompt: "test" });
    for (let i = 0; i < 300 && stores.tasks.get(first.taskId)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const failed = stores.tasks.get(first.taskId)!;
    assert.equal(failed.status, "failed");
    assert.match(failed.error || "", /Tela 未启动/);
    assert.equal(submissionDecision(failed, stores.tasks.events(failed.id)), "fail");
    assert.equal(stores.tasks.events(failed.id).some(e => e.type === "submission_not_submitted"), true);
    assert.equal(stores.tasks.events(failed.id).some(e => e.type === "submission_unknown"), false);
    const retry = dispatcher.retry(failed);
    for (let i = 0; i < 300 && stores.tasks.get(retry.id)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.notEqual(retry.id, failed.id);
    assert.equal(posts, 2);
});

test("a mismatched observation cannot attach another job's output; restart observes the original receipt", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const make = () => new CanvasVideoDispatcher(stores, {} as never, {} as never);
    const calls: string[] = [];
    let restored = false;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname.slice("/team".length);
        calls.push(`${init?.method || "GET"} ${path}`);
        if (path.startsWith("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (init?.method === "POST") return Response.json({ task_id: "original", error: "busy" }, { status: 503 });
        if (path === "/v1/videos/original") return Response.json({ id: restored ? "original" : "other", status: "completed",
            media: [{ url: baseUrl + (restored ? "/media/original.mp4" : "/media/wrong.mp4"), mime_type: "video/mp4" }] });
        assert.equal(path, "/media/original.mp4");
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
    });
    const dispatcher = make();
    const { taskId } = dispatcher.start({ model, prompt: "test" });
    await new Promise(resolve => setImmediate(resolve));
    const pending = stores.tasks.get(taskId)!;
    assert.equal(pending.status, "failed");
    assert.match(pending.error || "", /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    assert.equal(pending.outputs.length, 0);
    assert.throws(() => dispatcher.retry(pending), /原执行引擎/);
    restored = true;
    await make().reclaim(pending.id);
    for (let i = 0; i < 300 && stores.tasks.get(taskId)?.status === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const finished = stores.tasks.get(taskId)!;
    assert.equal(finished.status, "succeeded");
    assert.ok(!finished.error);
    assert.deepEqual(calls, ["GET /v1/models/custom%2Fpipe.json", "POST /v1/videos", "GET /v1/videos/original", "GET /v1/videos/original", "GET /media/original.mp4"]);
});

test("a deterministic rejection can be corrected; a conflicting 409 task identity cannot be resubmitted", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let posts = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (new URL(url).pathname.includes("/v1/video-submissions/")) return Response.json({}, { status: 404 });
        assert.equal(init?.method, "POST");
        return ++posts === 1 ? Response.json({ error: "bad field" }, { status: 422 })
            : Response.json({ task_id: "other", error: { message: "colliding identity", task_id: "conflict" } }, { status: 409 });
    });
    const first = dispatcher.start({ model, prompt: "synthetic" });
    await new Promise(resolve => setImmediate(resolve));
    const rejected = stores.tasks.get(first.taskId)!;
    assert.equal(rejected.status, "failed");
    assert.match(rejected.error || "", /bad field/);
    const next = dispatcher.retry(rejected);
    await new Promise(resolve => setImmediate(resolve));
    const conflict = stores.tasks.get(next.id)!;
    assert.equal(conflict.status, "failed");
    assert.equal(conflict.result?.engineSubmissionPending, true);
    assert.match(conflict.error || "", /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    assert.throws(() => dispatcher.retry(conflict), /原执行引擎/);
    assert.equal(posts, 2);
});

test("runner verdict: only a matching terminal engine receipt can identify a missing node", async t => {
    const { CanvasEngineClient } = await import("./engine-client.js");
    const code = "comfy_missing_required_node", message = "ComfyUI 缺少必要节点 Foo";
    const engine = new CanvasEngineClient(baseUrl);
    let body: Record<string, unknown> = {};
    t.mock.method(globalThis, "fetch", async () => Response.json(body));
    for (const [id, status, error, expected] of [
        ["original", "failed", { code, message }, code],
        ["original", "failed", { code: "generation_failed", message: code }, undefined],
        ["original", "failed", code, undefined],
        ["original", "cancelled", { code, message }, undefined],
    ] as const) {
        body = { id, status, error };
        assert.equal((await engine.waitVideo("original")).errorCode, expected);
    }
    body = { status: "failed", error: { code, message } };
    await assert.rejects(engine.waitVideo("original"), /未标明/);
    body = { id: "other", status: "failed", error: { code, message } };
    await assert.rejects(engine.waitVideo("original"), /任务不符/);

    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let creates = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (init?.method === "POST") { creates++; return Response.json({ id: "original" }, { status: 202 }); }
        assert.equal(url, baseUrl + "/v1/videos/original");
        return Response.json({ id: "original", status: "failed", error: { code, message } });
    });
    const { taskId } = dispatcher.start({ model, prompt: "synthetic" });
    for (let i = 0; i < 100 && stores.tasks.get(taskId)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    const child = stores.tasks.get(taskId)!;
    assert.equal(child.error, message);
    assert.equal(child.result?.engineFailureCode, code);
    assert.equal((child.result?.submission as any)?.outcome, "accepted", "the engine accepted this task");
    assert.equal(stores.tasks.events(taskId).find(e => e.type === "engine_submitted")?.payload.engineTaskId, "original");
    assert.equal(creates, 1);
});

test("exact request receipt can restore a missing POST receipt after restart and rejects foreign evidence", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const make = () => new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let requestId = "", lookup = 0, posts = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json", workflow_revision: revision });
        if (init?.method === "POST") {
            posts++;
            requestId = new Headers(init.headers).get("x-canvas-video-request-id")!;
            assert.match(requestId, /^[a-f0-9-]{36}$/);
            return Response.json({ error: "generic proxy outage" }, { status: 503 });
        }
        if (url === baseUrl + "/v1/video-submissions/" + requestId) {
            lookup++;
            return Response.json({ object: "canvas.video_submission.v1", request_id: lookup === 1 ? "foreign" : requestId,
                outcome: "accepted", model: "custom/pipe.json", workflow_revision: revision, task_id: "same-engine-job" });
        }
        if (url === baseUrl + "/v1/videos/same-engine-job") return Response.json({ id: "same-engine-job", status: "completed",
            media: [{ url: baseUrl + "/media/original.mp4", mime_type: "video/mp4" }] });
        assert.equal(url, baseUrl + "/media/original.mp4");
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
    });
    const { taskId } = make().start({ model, prompt: "exact recovery", workflowRevisionPin: pin });
    for (let i = 0; i < 300 && stores.tasks.get(taskId)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    const held = stores.tasks.get(taskId)!;
    assert.equal(held.result?.engineSubmissionPending, true);
    assert.equal(stores.tasks.events(taskId).find(e => e.type === "engine_video_request")?.payload.requestId, requestId);
    assert.equal(stores.tasks.events(taskId).some(e => e.type === "engine_submitted"), false);
    await make().reclaim(taskId);
    for (let i = 0; i < 300 && stores.tasks.get(taskId)?.status !== "succeeded"; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(stores.tasks.get(taskId)?.status, "succeeded");
    assert.equal(stores.tasks.events(taskId).find(e => e.type === "engine_submitted")?.payload.engineTaskId, "same-engine-job");
    assert.equal(posts, 1);
    assert.equal(lookup, 2);
});

test("only exact explicit pre-submit rejection unlocks a prior generic 503", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let requestId = "", posts = 0, exactRejection = false;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (init?.method === "POST") {
            posts++;
            requestId = new Headers(init.headers).get("x-canvas-video-request-id")!;
            return Response.json({ error: "generic 503" }, { status: 503 });
        }
        assert.equal(url, baseUrl + "/v1/video-submissions/" + requestId);
        if (!exactRejection) return Response.json({ queue_running: [], queue_pending: [] });
        return Response.json({ object: "canvas.video_submission.v1", request_id: requestId,
            outcome: "not_submitted", model: "custom/pipe.json", workflow_revision: null });
    });
    const original = dispatcher.start({ model, prompt: "no false negative" });
    for (let i = 0; i < 300 && stores.tasks.get(original.taskId)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    assert.throws(() => dispatcher.retry(stores.tasks.get(original.taskId)!), /原执行引擎/);
    exactRejection = true;
    const settled = await dispatcher.reclaim(original.taskId);
    assert.equal(settled.id, original.taskId);
    assert.equal(settled.result?.engineSubmissionPending, undefined);
    assert.match(settled.error || "", /确认本次请求未提交/);
    const newTask = dispatcher.retry(settled);
    assert.notEqual(newTask.id, original.taskId);
    for (let i = 0; i < 300 && stores.tasks.get(newTask.id)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(posts, 2);
});

test("malformed HTTP success on video status cannot turn an accepted POST into a retryable local error", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "ch", kind: "api", baseUrl }] });
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method || "GET"} ${url}`);
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (init?.method === "POST") return Response.json({ id: "original-video" });
        assert.equal(url, baseUrl + "/v1/videos/original-video");
        return Response.json(null);
    });
    const { taskId } = dispatcher.start({ model, prompt: "test malformed receipt" });
    for (let i = 0; i < 200 && stores.tasks.get(taskId)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    const held = stores.tasks.get(taskId)!;
    assert.equal(held.result?.engineSubmissionPending, true);
    assert.match(held.error || "", /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    assert.throws(() => dispatcher.retry(held), /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    assert.equal(calls.filter(call => call.startsWith("POST ")).length, 1);
});


test("recovery writes the original gateway model even if the canvas alias was remapped", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db); const alias = "ch::alias";
    const configure = (engineModel: string) => stores.settings.set("ai.config", { channels: [{
        id: "ch", kind: "api", baseUrl, models: [{ name: "alias", engineModel }]
    }] });
    configure("old-workflow");
    const make = () => new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let requestId = "", posts = 0, lookups = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/models/")) return Response.json({ id: "old-workflow" });
        if (init?.method === "POST") {
            posts++;
            assert.equal(JSON.parse(String(init.body)).model, "old-workflow");
            requestId = new Headers(init.headers).get("x-canvas-video-request-id")!;
            return Response.json({ error: "uncertain" }, { status: 503 });
        }
        if (url.includes("/v1/video-submissions/")) {
            if (++lookups === 1) return Response.json({ error: "offline" }, { status: 503 });
            return Response.json({ object: "canvas.video_submission.v1", request_id: requestId,
                outcome: "accepted", model: "old-workflow", task_id: "old-job" });
        }
        if (url.endsWith("/v1/videos/old-job")) return Response.json({ id: "old-job", status: "completed",
            media: [{ url: baseUrl + "/media/old.mp4", mime_type: "video/mp4" }] });
        assert.equal(url, baseUrl + "/media/old.mp4");
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
    });
    const { taskId } = make().start({ model: alias, prompt: "source" });
    for (let i = 0; i < 300 && stores.tasks.get(taskId)?.status !== "failed"; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(stores.tasks.get(taskId)?.status, "failed");
    configure("new-workflow");
    await make().reclaim(taskId);
    for (let i = 0; i < 300 && stores.tasks.get(taskId)?.status !== "succeeded"; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(stores.tasks.get(taskId)?.status, "succeeded");
    const receipt = stores.tasks.events(taskId).find(e => e.type === "engine_submitted")?.payload;
    assert.equal(receipt?.engineModel, "old-workflow");
    assert.equal(receipt?.model, alias);
    assert.equal(posts, 1);
});

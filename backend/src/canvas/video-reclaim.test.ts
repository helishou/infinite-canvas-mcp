import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { readSubmission, writeSubmission } from "../engine-contract/submission-outcome.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { CanvasH3Runner } from "./h3-runner.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";

function fixture() {
    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    return {
        db,
        stores,
        dispatcher,
        makeTask(id: string, status: "failed" | "succeeded" | "cancelled" | "running" | "queued", event?: Record<string, unknown>) {
            stores.tasks.create(id, "canvas-video", { model: "ch1::custom/pipe.json" }, {});
            stores.tasks.update(id, { status });
            if (event) stores.tasks.addEvent(id, "engine_submitted", event);
        },
    };
}

test("回捞拒绝没有引擎任务映射的旧失败任务", async () => {
    const { db, dispatcher, makeTask } = fixture();
    try {
        makeTask("old-failed", "failed");
        await assert.rejects(async () => await dispatcher.reclaim("old-failed"), /没有记录可核实的引擎任务 id/);
    } finally { db.close(); }
});

test("回捞拒绝仍在运行或已成功的任务，状态不会被改动", async () => {
    const { db, stores, dispatcher, makeTask } = fixture();
    try {
        makeTask("done", "succeeded", { engineTaskId: "engine-1", baseUrl: "http://127.0.0.1:9999", model: "ch1::custom/pipe.json" });
        await assert.rejects(async () => await dispatcher.reclaim("done"), /不可回捞/);
        assert.equal(stores.tasks.get("done")?.status, "succeeded");
        assert.equal(stores.tasks.events("done").some((event) => event.type === "engine_reclaim"), false);
    } finally { db.close(); }
});

test("原引擎渠道不在设置里时明确拒绝，不猜测目标", async () => {
    const { db, stores, dispatcher, makeTask } = fixture();
    try {
        stores.settings.set("ai.config", { channels: [] });
        makeTask("orphan", "failed", { engineTaskId: "engine-3", baseUrl: "http://127.0.0.1:9999", model: "ch1::custom/pipe.json" });
        await assert.rejects(async () => await dispatcher.reclaim("orphan"), /原引擎渠道已不在设置里/);
        assert.equal(stores.tasks.get("orphan")?.status, "failed", "拒绝时任务状态保持不变");
    } finally { db.close(); }
});

// Simulate two engines which may allocate the same task ID. No call may
// leave this process, including model lookups or accidental resubmission.
function mockEngine(t: TestContext) {
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method || "GET"} ${url}`);
        if (url.endsWith("/reclaim")) return Response.json({ status: "running" });
        if (url.endsWith("/v1/videos")) return Response.json({ id: "new-submission" });
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        return Response.json({ status: "failed", error: "mock terminal result" });
    });
    return requests;
}

const model = "ch1::custom/pipe.json";
const baseUrl = "https://engine.invalid/team";
const configured = { channels: [{ id: "ch1", kind: "api", baseUrl: baseUrl + "/" }] };

test("重启后不能把旧引擎任务号发到新服务或另一项目地址", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests = mockEngine(t);
    for (const other of ["https://previous.invalid/team", "https://engine.invalid/other-team"]) {
        const id = new URL(other).hostname;
        makeTask(id, "running", { model, baseUrl: other, engineTaskId: "original" });
        dispatcher.resume(stores.tasks.get(id)!);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, []);
    for (const task of stores.tasks.list({ kind: "canvas-video" })) {
        assert.equal(task.status, "failed");
        assert.match(task.error || "", /原引擎渠道/);
    }
});

test("回执缺字段或身份不符时重启只保留核对提示，手动回捞也不能重新提交", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests = mockEngine(t);
    const cases = [
        { model, engineTaskId: "original" },
        { model: "other::custom/pipe.json", baseUrl, engineTaskId: "original" },
        { model, baseUrl },
        { model, baseUrl, engineTaskId: "  " },
    ];
    for (const [index, receipt] of cases.entries()) {
        const id = `resume-${index}`;
        makeTask(id, "running", receipt);
        dispatcher.resume(stores.tasks.get(id)!);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, []);
    const missingReceipt = /^ENGINE_VIDEO_STATUS_UNVERIFIED: 原执行引擎未返回可核实的提交回执；.*不会重新提交$/;
    for (const task of stores.tasks.list({ kind: "canvas-video" })) {
        assert.equal(task.status, "failed");
        assert.equal(task.result?.engineSubmissionPending, true);
        assert.match(task.error || "", missingReceipt);
        assert.equal(stores.tasks.events(task.id).filter(event => event.type === "submission_unknown").length, 1);
        assert.throws(() => dispatcher.retry(task), /原执行引擎/);
        await assert.rejects(dispatcher.reclaim(task.id), { code: "ENGINE_VIDEO_STATUS_UNVERIFIED", message: missingReceipt });
        assert.equal(stores.tasks.get(task.id)?.status, "failed");
        assert.equal(stores.tasks.events(task.id).filter(event => event.type === "engine_submitted").length, 1);
    }
    assert.deepEqual(requests, []);
});

test("渠道地址变更后的手动回捞保留原任务；还原地址后只接回原任务", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    const requests = mockEngine(t);
    makeTask("restore", "cancelled", { model, baseUrl, engineTaskId: "original" });
    stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: "https://other.invalid" }] });
    await assert.rejects(dispatcher.reclaim("restore"), /原引擎渠道/);
    assert.equal(stores.tasks.get("restore")?.status, "cancelled");
    assert.deepEqual(requests, []);
    stores.settings.set("ai.config", configured);
    const task = await dispatcher.reclaim("restore");
    assert.equal(task.id, "restore");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [`POST ${baseUrl}/api/tasks/original/reclaim`, `GET ${baseUrl}/v1/videos/original`]);
    assert.equal(stores.tasks.get("restore")?.error, "mock terminal result");
});

test("重启后只重放未提交的引擎任务，提交结果不明时严禁调起生成", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests = mockEngine(t);
    makeTask("no-ack", "running");
    makeTask("in-flight", "queued");
    stores.tasks.addEvent("in-flight", "h3_dispatching", {});
    for (const id of ["no-ack", "in-flight"]) dispatcher.resume(stores.tasks.get(id)!);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, []);
    for (const id of ["no-ack", "in-flight"]) {
        assert.equal(stores.tasks.get(id)?.status, "failed");
        assert.equal(stores.tasks.get(id)?.result?.engineSubmissionPending, true);
        assert.throws(() => dispatcher.retry(stores.tasks.get(id)!), /原执行引擎/);
    }
    assert.deepEqual(requests, []);
});

test("同名直连模型不抢占 ComfyUI 渠道的原执行引擎", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    const requests = mockEngine(t);
    const previous = process.env.COMFYUI2API_URL;
    process.env.COMFYUI2API_URL = baseUrl;
    t.after(() => {
        if (previous === undefined) delete process.env.COMFYUI2API_URL;
        else process.env.COMFYUI2API_URL = previous;
    });
    stores.settings.set("ai.config", { channels: [
        { id: "direct", kind: "api", baseUrl: "https://other.invalid", models: [{ name: "custom/pipe.json" }] },
        { id: "ch1", kind: "comfyui", models: [{ name: "custom/pipe.json" }] },
    ] });
    makeTask("comfy", "failed", { model, baseUrl, engineTaskId: "comfy-original" });
    await dispatcher.reclaim("comfy");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [`POST ${baseUrl}/api/tasks/comfy-original/reclaim`, `GET ${baseUrl}/v1/videos/comfy-original`]);
});

test("仅有任务结果中的未发出标记，缺少提交事件凭证时不能自动重投", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests = mockEngine(t);
    makeTask("unverified", "running");
    stores.tasks.update("unverified", { result: { submission: {
        version: 1, outcome: "not_submitted", retryClass: "correct_input", provider: "local", intentAt: 1,
    } } });
    dispatcher.resume(stores.tasks.get("unverified")!);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, []);
    assert.match(stores.tasks.get("unverified")?.error || "", /原执行引擎/);
});

test("普通排队、已确认未发出和用户明确重试失败任务仍能各提交一次", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests = mockEngine(t);
    makeTask("queued", "queued");
    makeTask("not-sent", "running");
    writeSubmission(stores.tasks, "not-sent", { outcome: "not_submitted", retryClass: "correct_input", provider: "local" });
    makeTask("preflight", "failed");
    for (const id of ["queued", "not-sent"]) dispatcher.resume(stores.tasks.get(id)!);
    const retry = dispatcher.retry(stores.tasks.get("preflight")!);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(retry.id, "preflight");
    assert.equal(requests.filter(url => url === `POST ${baseUrl}/v1/videos`).length, 3);
    for (const id of ["queued", "not-sent", retry.id]) {
        assert.equal(stores.tasks.events(id).filter(event => event.type === "engine_submitted").length, 1);
        assert.equal(stores.tasks.get(id)?.error, "mock terminal result");
        assert.equal(readSubmission(stores.tasks.get(id), stores.tasks.events(id))?.record.outcome, "accepted");
    }
});

test("未发出证据不能复用：重放在提交窗口再次中断也不重复生成", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const id = "interrupted-replay";
    makeTask(id, "running");
    writeSubmission(stores.tasks, id, { outcome: "not_submitted", retryClass: "correct_input" });
    let posts = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
        if (url.includes("/v1/models/")) return Response.json({ id: "custom/pipe.json" });
        if (url.includes("/v1/video-submissions/")) return Response.json({}, { status: 404 });
        posts++;
        return new Promise<Response>(() => {}); // 模拟旧进程在收到回执前退出
    });
    dispatcher.resume(stores.tasks.get(id)!);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(posts, 1);
    const restarted = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    restarted.resume(stores.tasks.get(id)!);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(posts, 1);
    assert.equal(stores.tasks.get(id)?.result?.engineSubmissionPending, true);
});

test("重启按最新回执接回原视频并归档，影像只写回原绑定节点一次", async t => {
    const { db, stores, dispatcher } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const id = "bound-video";
    db.createCanvasProject({ id: "p", nodes: [
        { id: "video", type: "video", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { runtimeTaskId: id, status: "loading" } },
    ], connections: [] });
    stores.tasks.create(id, "canvas-video", { projectId: "p", nodeId: "video", model, prompt: "mock" }, { executor: "engine" });
    stores.tasks.update(id, { status: "running" });
    stores.tasks.addEvent(id, "engine_submitted", { engineTaskId: "stale", baseUrl, model });
    stores.tasks.addEvent(id, "engine_submitted", { engineTaskId: "original", baseUrl });
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method || "GET"} ${url}`);
        if (url.endsWith(".mp4")) return new Response(Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"), { headers: { "content-type": "video/mp4" } });
        return Response.json({ status: "completed", media: [{ url: baseUrl + "/media/movie.mp4", mime_type: "video/mp4" }] });
    });
    dispatcher.resume(stores.tasks.get(id)!);
    for (let i = 0; i < 500 && stores.tasks.get(id)?.status === "running"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(requests, [`GET ${baseUrl}/v1/videos/original`, `GET ${baseUrl}/media/movie.mp4`]);
    const task = stores.tasks.get(id)!;
    assert.equal(task.status, "succeeded");
    const [node] = stores.projects.get("p")!.nodes as Array<{ metadata: Record<string, string> }>;
    assert.equal(node.metadata.generationTaskId, id);
    assert.equal(node.metadata.storageKey, task.outputs[0].storageKey);
    assert.equal(stores.media.meta(node.metadata.storageKey)?.mimeType, "video/mp4");
    assert.equal(db.readCanvasChanges("p", 0).commits.filter(commit => commit.operationId === `video-task-result:${id}`).length, 1);
});

test("cancel after restart stops the exact owned H3 child and contacts only its pinned gateway", async t => {
    const { db, stores, dispatcher } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method || "GET"} ${url}`);
        return Response.json({ id: "original-ours", status: "cancelled" });
    });
    const make = (parentId: string, boundParentId: string, originalUrl = baseUrl) => {
        const id = parentId + "-child";
        const plan = { nodeId: "n", segmentId: "s" };
        const task = stores.tasks.create(parentId, "canvas-h3-run", { projectId: "p", nodeId: "n" }, {});
        stores.tasks.update(task.id, { status: "running", result: { plans: [plan], currentChildTaskId: id } });
        stores.tasks.create(id, "canvas-video", { model }, { parentTaskId: boundParentId, canvasBinding: { projectId: "p", ...plan } });
        stores.tasks.update(id, { status: "running" });
        stores.tasks.addEvent(id, "engine_submitted", { engineTaskId: "original-" + parentId, model, baseUrl: originalUrl });
        return id;
    };
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { runtimeTaskId: "ours",
        segments: [{ id: "s", status: "loading", runtimeTaskId: "ours-child", parentTaskId: "ours",
            result: "/media/previous.mp4", resultStorageKey: "previous.mp4" }] } }], connections: [] });
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher);
    const ours = make("ours", "ours");
    const foreign = make("foreign", "other-parent");
    const moved = make("moved", "moved", "https://old-engine.invalid/team");
    for (const id of ["ours", "foreign", "moved"]) assert.equal((await runner.cancel(id)).status, "cancelled");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stores.tasks.get(ours)!.status, "cancelled");
    assert.equal(stores.tasks.get(ours)?.result?.submissionReviewDisposition, "released_cancelled");
    const clip = (stores.projects.get("p")!.nodes[0].metadata as { segments: Array<Record<string, unknown>> }).segments[0];
    assert.equal(clip.status, "cancelled");
    assert.equal(clip.runtimeTaskId, "");
    assert.equal(clip.parentTaskId, "");
    assert.ok(!clip.recoverableVideoTaskId);
    assert.equal(clip.resultStorageKey, "previous.mp4");
    await dispatcher.reclaim(ours);
    assert.equal(stores.tasks.get(foreign)!.status, "running");
    assert.equal(stores.tasks.get(moved)!.status, "cancelled");
    assert.deepEqual(requests, [`POST ${baseUrl}/v1/tasks/original-ours/cancel`]);
});

test("an orphan H3 parent restarts original receipt observation without executing a new video", async t => {
    const { db, stores, dispatcher } = fixture();
    t.after(() => db.close());
    stores.settings.set("ai.config", configured);
    const calls = mockEngine(t);
    const plan = { nodeId: "n", segmentId: "s" };
    const parent = stores.tasks.create("orphan-parent", "canvas-h3-run", { projectId: "p", nodeId: "n" }, {});
    const child = stores.tasks.create("orphan-child", "canvas-video", { model }, { executor: "engine",
        parentTaskId: parent.id, canvasBinding: { projectId: "p", ...plan } });
    stores.tasks.update(child.id, { status: "running" });
    stores.tasks.addEvent(child.id, "engine_submitted", { engineTaskId: "same-job", baseUrl, model });
    const running = stores.tasks.update(parent.id, { status: "running", result: { plans: [plan], currentChildTaskId: child.id } });
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher);
    await Promise.all([runner.reconcileOrphanedRunning(running), runner.reconcileOrphanedRunning(running)]);
    for (let i = 0; i < 300 && stores.tasks.get(child.id)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(await runner.reconcileOrphanedRunning(running), true);
    assert.deepEqual(calls, [`GET ${baseUrl}/v1/videos/same-job`]);
    assert.equal(stores.tasks.get(parent.id)?.status, "failed");
    assert.equal(stores.tasks.get(parent.id)?.error, "mock terminal result");
});

test("same gateway URL cannot authorize recovery under a replacement channel", async t => {
    const { db, stores, dispatcher, makeTask } = fixture();
    t.after(() => db.close());
    const requests = mockEngine(t);
    // Unqualified legacy model resolves to a replacement channel at the same
    // URL, but its task namespace / credentials are not authorized by receipt.
    stores.settings.set("ai.config", { channels: [{ id:"ch1", kind:"api", baseUrl }] });
    makeTask("wrong-namespace", "failed", { model, baseUrl, channelId:"original-channel", engineTaskId:"remote" });
    await assert.rejects(dispatcher.reclaim("wrong-namespace"), /原引擎渠道已不在设置里/);
    assert.deepEqual(requests, []);
    assert.equal(stores.tasks.get("wrong-namespace")?.status,"failed");
});

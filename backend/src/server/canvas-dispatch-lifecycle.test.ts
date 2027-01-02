import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import express from "express";
import { CANVAS_GENERATION_PATH, canvasTaskActionPath, canvasTaskPath } from "@basketikun/canvas-agent/generation-api";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { buildMediaCheckpoint } from "../drama/media-recovery.js";
import { CanvasAudioDispatcher } from "../canvas/audio-dispatcher.js";
import { CanvasTextDispatcher } from "../canvas/text-dispatcher.js";
import { CanvasH3Runner } from "../canvas/h3-runner.js";
import { CanvasVideoDispatcher } from "../canvas/video-dispatcher.js";
import { channelConcurrency } from "../canvas/channel-concurrency.js";
import { CanvasGenerationService } from "../canvas/generation-service.js";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import { registerCanvasGenerationRoutes } from "./canvas-generation-routes.js";
import { registerGenerationLogHttpRoutes } from "./generation-log-http-routes.js";
import { registerTaskLifecycleHttpRoutes } from "./task-lifecycle-http-routes.js";

async function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    const events = new BackendEventBus();
    db.createCanvasProject({ id: "p", nodes: [{ id: "source", type: "config", position: { x: 0, y: 0 }, width: 320, height: 240, metadata: {} }], connections: [] });
    stores.settings.set("ai.config", { channelConcurrency: 1, channels: [
        { id: "local", kind: "comfyui", models: [{ name: "movie", workflowRouting: { text: "movie.json" } }] },
        { id: "api", apiFormat: "openai", apiKey: "fixture", baseUrl: "http://127.0.0.1:0",
            models: [{ name: "words", capability: "text" }, { name: "tts", capability: "audio" }] },
    ] });
    const calls: string[] = [];
    const audio = new CanvasAudioDispatcher(stores, {
        run(input: Record<string, unknown>, id: string, params: Record<string, unknown>) {
            calls.push(id);
            stores.tasks.create(id, "direct-audio", input, params);
            const stored = stores.media.store(Buffer.from("ID3-audio-fixture"), { mimeType: "audio/mpeg", name: "voice.mp3", category: "output" });
            const media = [{ url: stores.media.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, bytes: stored.bytes }];
            return stores.tasks.update(id, { status: "succeeded", result: { media } });
        },
    } as never);
    const text = new CanvasTextDispatcher({ url: "http://127.0.0.1:0" } as never, stores, async () => { calls.push("text"); return "ok"; });
    const video = new CanvasVideoDispatcher(stores, { getConfig: () => ({ fields: [] }) } as never, {} as never);
    t.mock.method(CanvasEngineClient.prototype, "modelInfo", async () => ({ fields: [], mediaInputs: { images: [], videos: [], audios: [] } }));
    t.mock.method(CanvasEngineClient.prototype, "createVideo", async () => { calls.push("video"); throw new Error("unexpected video submission"); });
    const app = express();
    app.use(express.json());
    registerCanvasGenerationRoutes(app, new CanvasGenerationService({} as never, stores, events, text, video, undefined, audio));
    registerGenerationLogHttpRoutes(app, { db, stores, events });
    const runner = new CanvasH3Runner(stores, events, video);
    let cancelH3: ((id: string) => ReturnType<typeof stores.tasks.create>) | undefined;
    registerTaskLifecycleHttpRoutes(app, { db, stores, events, deps: {
        cancelTask: task => task.kind === "canvas-h3-run" ? (cancelH3 ? cancelH3(task.id) : runner.cancel(task.id)) : task.kind === "canvas-video" ? video.cancel(task.id) : task.kind === "canvas-text" ? text.cancel(task.id) : audio.cancel(task.id),
        retryTask: task => audio.retry(task),
    } });
    const server = app.listen(0, "127.0.0.1");
    t.after(() => { server.close(); server.closeAllConnections(); db.close(); });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = "http://127.0.0.1:" + address.port;
    async function request(path: string, body?: object, status = 200) {
        const response = await fetch(baseUrl + path, body === undefined ? {} : {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const result = await response.json();
        assert.equal(response.status, status, result.error);
        return result;
    }
    return { db, stores, calls, request, video, setH3Cancel: (fn: typeof cancelH3) => { cancelH3 = fn; } };
}

for (const [mode, model, bucket] of [
    ["text", "api::words", "text:api"], ["audio", "api::tts", "audio:default"], ["video", "local::movie", "video:local"],
] as const) {
    test(mode + "：取消排队任务后再放行，任务、生成历史和画布保持取消，不能提交子任务", async t => {
        const { db, calls, request } = await fixture(t);
        const id = mode + "-cancel";
        const release = channelConcurrency.tryAcquire(bucket, 1)!;
        try {
            const started = await request(CANVAS_GENERATION_PATH, { projectId: "p", nodeId: "source", mode, model, prompt: "test", clientTaskId: id }, 201);
            assert.equal(started.task.status, "queued");
            assert.equal(channelConcurrency.stats(bucket).waiting, 1);
            const logsPath = "/generation-logs?runtimeTaskId=" + id;
            const queued = (await request(logsPath)).logs[0];
            const exact = await request("/generation-logs/" + encodeURIComponent(queued.id));
            assert.equal(exact.log.id, queued.id);
            assert.equal(exact.log.runtimeTaskId, id);

            const compact = (await request(logsPath + "&summary=true")).logs[0];
            const cancelled = await request(canvasTaskActionPath(id, "cancel"), {});
            assert.equal(cancelled.task.status, "cancelled");
            const closed = (await request(logsPath)).logs[0];
            const snapshot = db.getCanvasProject("p");
            const events = db.listTaskEvents(id);
            release();
            await flush();
            assert.deepEqual(calls, []);
            assert.deepEqual(channelConcurrency.stats(bucket), { active: 0, waiting: 0 });
            const after = await request(canvasTaskPath(id));
            assert.equal(after.task.status, "cancelled");
            assert.equal(queued.status, "queued");
            assert.match(queued.waitReason, /渠道并发已满/);
            assert.equal(compact.waitReason, started.task.params.waitReason);
            assert.equal(compact.waitReason, queued.waitReason);
            assert.deepEqual(compact.params, {});
            assert.equal(cancelled.task.params.waitReason, "");
            assert.deepEqual(after.task, cancelled.task);
            assert.deepEqual(after.events, events);
            assert.deepEqual(db.getCanvasProject("p"), snapshot);
            const { logs } = await request(logsPath);
            assert.deepEqual(logs, [closed]);
            assert.deepEqual(logs.map((log: { status: string }) => log.status), ["cancelled"]);
            assert.equal(logs[0].waitReason, undefined);
            if (mode === "video") assert.equal((await request(canvasTaskActionPath(id, "cancel"), {})).task.status, "cancelled");
            else assert.equal((await request(canvasTaskActionPath(id, "cancel"), {}, 409)).code, "TASK_TERMINAL");
        } finally { release(); await flush(); }
    });
}

test("视频选路 await 中取消也不能复活或请求引擎", async t => {
    const { db, calls, video } = await fixture(t);
    const { taskId } = video.start({ projectId: "p", nodeId: "source", prompt: "movie", model: "local::movie" });
    await video.cancel(taskId);
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(db.getTask(taskId)?.status, "cancelled");
    assert.equal(db.listGenerationLogs({ runtimeTaskId: taskId })[0].status, "cancelled");
});

test("同一音频幂等键在取消、重试、成功后只回放原任务；显式重试独立归档一次", async t => {
    const { db, stores, calls, request } = await fixture(t);
    const id = "audio-original";
    const command = { projectId: "p", nodeId: "source", mode: "audio", model: "api::tts", prompt: "原文", params: { voice: "fixture" }, idempotencyKey: id };
    const release = channelConcurrency.tryAcquire("audio:default", 1)!;
    const submit = () => request(CANVAS_GENERATION_PATH, command, 201);
    let retryId: string;
    try {
        const [first, replay] = await Promise.all([submit(), submit()]);
        assert.equal(first.taskId, id);
        assert.equal(replay.taskId, id);
        await request(canvasTaskActionPath(id, "cancel"), {});
        assert.equal((await submit()).task.status, "cancelled");
        const retry = await request(canvasTaskActionPath(id, "retry"), {}, 201);
        assert.equal(retry.parentTaskId, id);
        retryId = retry.task.id;
        assert.notEqual(retryId, id);
        assert.equal(retry.task.status, "queued");
        assert.deepEqual(calls, []);
    } finally { release(); await flush(); }
    assert.deepEqual(calls, ["audio-child-" + retryId]);
    const retry = db.getTask(retryId)!;
    assert.equal(retry.status, "succeeded");
    assert.equal(stores.tasks.events(retryId).find(e => e.type === "retry")?.payload.parentTaskId, id);
    const output = db.listGenerationLogs({ runtimeTaskId: retryId })[0];
    assert.equal(output.status, "success");
    assert.deepEqual(output.outputs, retry.result?.media);
    const storageKey = String(output.outputs[0].storageKey);
    assert.deepEqual(await stores.media.read(storageKey), Buffer.from("ID3-audio-fixture"));
    const project = db.getCanvasProject("p")!;
    const node = (project.nodes as Array<Record<string, any>>).find(n => n.id === retry.nodeId);
    assert.equal(node?.metadata.storageKey, storageKey);
    assert.equal(node?.metadata.generationTaskId, retryId);
    assert.equal((await submit()).task.status, "cancelled");
    assert.match((await request(CANVAS_GENERATION_PATH, { ...command, prompt: "改写" }, 400)).error, /幂等键/);
    assert.equal(db.getTask(id)?.status, "cancelled");
    assert.equal(db.listGenerationLogs({ runtimeTaskId: id })[0].status, "cancelled");
    assert.deepEqual(db.getCanvasProject("p"), project);
    assert.deepEqual(calls, ["audio-child-" + retryId]);
});

test("音频成功回执可重放，已清理任务 ID 和不匹配请求不能启动新执行", async t => {
    const { db, request, calls } = await fixture(t);
    const command = { mode: "audio", model: "api::tts", prompt: "test", idempotencyKey: "audio-key" };
    const first = await request(CANVAS_GENERATION_PATH, command, 201);
    assert.equal(first.task.status, "succeeded");
    const repeated = await request(CANVAS_GENERATION_PATH, command, 201);
    assert.equal(first.taskId, command.idempotencyKey);
    assert.deepEqual(repeated.task, first.task);
    const now = new Date().toISOString();
    db.recordTaskTombstone("audio-pruned", "canvas-audio", "succeeded", now, now, 1);
    const gone = await request(CANVAS_GENERATION_PATH, { ...command, idempotencyKey: "audio-pruned" }, 400);
    assert.equal(gone.code, "TASK_HISTORY_PRUNED");
    assert.equal(db.getTask("audio-pruned"), null);
    assert.deepEqual(calls, ["audio-child-audio-key"]);
});

test("核对原任务回执时只读取持久状态，不读取事件历史或引擎预览", async t => {
    const { stores, request } = await fixture(t);
    const id = "receipt-while-engine-unavailable";
    stores.tasks.create(id, "canvas-video", { projectId: "p", nodeId: "source", segmentId: "clip" }, {});
    const history = t.mock.method(stores.tasks, "events", () => {
        throw new Error("receipt must not consult the event store");
    });
    const result = await request(canvasTaskPath(id) + "?view=receipt");
    assert.equal(result.task.id, id);
    assert.equal(result.task.status, "queued");
    assert.equal(result.task.projectId, "p");
    assert.equal(result.task.segmentId, "clip");
    assert.equal("preview" in result, false);
    assert.equal("events" in result, false);
    assert.equal(history.mock.callCount(), 0);
    t.mock.restoreAll();

    // Failed archival remains distinguishable from a failed generation.
    const checkpoint = buildMediaCheckpoint({ media: [{ storageKey: "video:fixture", mimeType: "video/mp4" }] }, "archive")!;
    stores.tasks.update(id, { status: "failed", params: { mediaRecovery: checkpoint }, error: "save failed" });
    const failed = await request(canvasTaskPath(id) + "?view=receipt");
    assert.equal(failed.task.canRecoverMedia, true);
    assert.equal(failed.task.recoveryStage, "archive");
    assert.equal("mediaRecovery" in failed.task.params, false);
    assert.equal((await request(canvasTaskPath("missing") + "?view=receipt", undefined, 404)).code, "TASK_NOT_FOUND");
});

test("轻量任务轮询不加载正文，保留终态与原任务不存在语义", async t => {
    const { db, stores, request } = await fixture(t);
    const id = "studio-prompt-status-only";
    stores.tasks.create(id, "canvas-text", { prompt: "大量制作稿".repeat(10_000) }, {});
    const taskRead = t.mock.method(db, "getTask", () => { throw new Error("must not hydrate task"); });
    const statusPath = canvasTaskPath(id) + "/status";
    assert.deepEqual(await request(statusPath), { ok: true, task: { id, status: "queued" } });
    db.db.prepare("UPDATE tasks SET status='succeeded' WHERE id=?").run(id);
    assert.deepEqual(await request(statusPath), { ok: true, task: { id, status: "succeeded" } });
    const absent = await request(canvasTaskPath("missing") + "/status", undefined, 404);
    assert.equal(absent.code, "TASK_NOT_FOUND");
    assert.equal(taskRead.mock.callCount(), 0);
});

test("H3 停止 HTTP 回执以本地持久状态为准", async t => {
    const { stores, calls, request, setH3Cancel } = await fixture(t);
    const id = "h3-batch";
    stores.tasks.create(id, "canvas-h3-run", { projectId: "p" }, {});
    const old = stores.tasks.update(id, { status: "running", result: { stopAfterCurrent: true } });
    setH3Cancel(() => old);
    const path = canvasTaskActionPath(id, "cancel");
    const pending = await request(path, {}, 409);
    assert.equal(pending.code, "TASK_CANCEL_NOT_APPLIED");
    assert.deepEqual(pending.task, { id, status: "running" });

    setH3Cancel(target => { stores.tasks.cancel(target); return old; });
    const response = await request(path, {});
    assert.equal(response.task.id, id);
    assert.equal(response.task.status, "cancelled");
    assert.deepEqual((await request(canvasTaskPath(id) + "/status")).task, { id, status: "cancelled" });
    assert.deepEqual(calls, []);
});

test("停止请求经过真实 H3 runner，旧 Tela 停止挂起的父子任务也能在画布收口", async t => {
    const { db, stores, calls, request } = await fixture(t);
    const parentId = "legacy-tela-batch";
    const childId = "legacy-tela-video";
    const plan = { nodeId: "h3", segmentId: "clip" };
    db.createCanvasProject({ id: "tela", nodes: [{
        id: plan.nodeId, type: "minimax-h3", metadata: {
            status: "loading", runtimeTaskId: parentId, segments: [
                { id: plan.segmentId, status: "loading", parentTaskId: parentId, runtimeTaskId: childId },
                { id: "next", status: "queued", parentTaskId: parentId },
            ],
        },
    }], connections: [] });
    stores.tasks.create(parentId, "canvas-h3-run", { projectId: "tela", nodeId: plan.nodeId }, {});
    stores.tasks.update(parentId, { status: "running", result: { plans: [plan], currentChildTaskId: childId, stopAfterCurrent: true } });
    stores.tasks.create(childId, "canvas-video", {}, { parentTaskId: parentId, canvasBinding: { projectId: "tela", ...plan } });
    stores.tasks.update(childId, { status: "running" });
    stores.tasks.addEvent(childId, "engine_submitted", { engineTaskId: "remote", model: "tela-h3", baseUrl: "http://127.0.0.1:0" });
    const path = canvasTaskActionPath(parentId, "cancel");
    for (let attempt = 0; attempt < 2; attempt++) assert.equal((await request(path, {})).task.status, "cancelled");
    assert.equal(stores.tasks.get(childId)?.status, "cancelled");
    const [node] = stores.projects.get("tela")!.nodes as Array<{ metadata: { runtimeTaskId: string; segments: Array<{ status: string; runtimeTaskId?: string }> } }>;
    assert.equal(node.metadata.runtimeTaskId, "");
    assert.deepEqual(node.metadata.segments.map(clip => clip.status), ["cancelled", "cancelled"]);
    assert.deepEqual(calls, []);
});

test("H3 本地停止：缺失父任务只解除原 Clip 旧绑定，活动子任务、换绑和相邻成片保持原样", async t => {
    const { db, stores, request, calls } = await fixture(t);
    const old = "absent-parent", path = canvasTaskActionPath(old, "cancel");
    const binding = { projectId: "orphan-canvas", nodeId: "h3", segmentId: "a", childTaskId: "child" };
    const clip = { id: "a", start: 0, duration: 5, parentTaskId: old, runtimeTaskId: "child", status: "loading", prompt: "保留正文", resultStorageKey: "keep.mp4" };
    const other = { id: "b", start: 5, duration: 5, parentTaskId: "live", runtimeTaskId: "", status: "queued" };
    db.createCanvasProject({ id: binding.projectId, nodes: [{ id: "h3", type: "minimax-h3:video", metadata: {
        runtimeTaskId: old, status: "loading", segments: [clip, other],
    } }], connections: [] });
    const saved = () => stores.projects.get(binding.projectId)!;
    const snap = saved();
    await request(path, {}, 404);
    for (const mismatch of [{ segmentId: "b" }, { nodeId: "wrong" }, { projectId: "p" }, { childTaskId: "newer" }]) {
        assert.equal((await request(path, { binding: { ...binding, ...mismatch } }, 409)).code, "TASK_BINDING_CHANGED");
    }
    stores.tasks.create("child", "canvas-video", { ...binding, parentTaskId: old }, {});
    assert.equal((await request(path, { binding }, 409)).code, "TASK_BINDING_CHANGED");
    assert.deepEqual(saved(), snap);
    stores.tasks.cancel("child");
    const response = await request(path, { binding });
    assert.equal(response.task, undefined, "do not invent a cancelled task");
    assert.deepEqual(response.releasedBinding, { projectId: binding.projectId, nodeId: "h3", segmentId: "a", taskId: old });
    const [node] = saved().nodes as Array<{ metadata: { runtimeTaskId: string; segments: any[] } }>;
    assert.equal(node.metadata.runtimeTaskId, "live");
    assert.deepEqual(node.metadata.segments[1], other);
    assert.deepEqual(node.metadata.segments[0], { ...clip, runtimeTaskId: "", parentTaskId: "", status: "idle", progress: 0 });
    assert.equal(stores.tasks.get(old), null);
    assert.equal((await request(path, { binding }, 409)).code, "TASK_BINDING_CHANGED");

    const livePath = canvasTaskActionPath("live", "cancel");
    stores.tasks.create("live", "canvas-h3-run", { projectId: binding.projectId, nodeId: "h3", segmentId: "b" }, {});
    assert.equal((await request(livePath, { binding }, 409)).code, "TASK_BINDING_CHANGED");
    assert.equal(stores.tasks.get("live")?.status, "queued");
    assert.equal((await request(livePath, { binding: { ...binding, segmentId: "b", childTaskId: "" } })).task.status, "cancelled");
    assert.deepEqual(calls, []);
});

test("stale child or parent binding cannot stop another task; historical pruned IDs are never missing or retried", async t => {
    const { db, stores, request, calls } = await fixture(t);
    const projectId = "bound", nodeId = "h3", segmentId = "s";
    const binding = { projectId, nodeId, segmentId, childTaskId: "child-current" };
    db.createCanvasProject({ id: projectId, nodes: [{ id: nodeId, type: "minimax-h3:video", metadata: { segments: [
        { id: segmentId, status: "loading", runtimeTaskId: "child-current", parentTaskId: "parent" },
    ] } }], connections: [] });
    stores.tasks.create("parent", "canvas-h3-run", { projectId }, {});
    stores.tasks.create("child-current", "canvas-video", {}, { parentTaskId: "parent", canvasBinding: { projectId, nodeId, segmentId } });
    stores.tasks.create("child-stale", "canvas-video", {}, { parentTaskId: "parent", canvasBinding: { projectId, nodeId, segmentId } });
    const wrong = await request(canvasTaskActionPath("child-stale", "cancel"), { binding: { ...binding, childTaskId: "child-stale", scope: "child" } }, 409);
    assert.equal(wrong.code, "TASK_BINDING_CHANGED");
    assert.equal((await request(canvasTaskActionPath("parent", "cancel"), { binding: { ...binding, childTaskId: "child-stale", scope: "parent" } }, 409)).code, "TASK_BINDING_CHANGED");
    assert.equal(stores.tasks.get("child-stale")?.status, "queued");
    assert.equal(stores.tasks.get("parent")?.status, "queued");
    const cancelled = await request(canvasTaskActionPath("child-current", "cancel"), { binding: { ...binding, scope: "child" } });
    assert.equal(cancelled.task.status, "cancelled");
    assert.equal(stores.tasks.get("parent")?.status, "queued");
    const now = new Date().toISOString();
    db.recordTaskTombstone("gone", "canvas-video", "succeeded", now, now, 1);
    for (const route of [canvasTaskPath("gone"), canvasTaskPath("gone") + "/status", canvasTaskPath("gone") + "?view=receipt"])
        assert.equal((await request(route, undefined, 410)).code, "TASK_HISTORY_PRUNED");
    for (const action of ["cancel", "retry", "reclaim"] as const)
        assert.equal((await request(canvasTaskActionPath("gone", action), {}, 410)).code, "TASK_HISTORY_PRUNED");
    assert.deepEqual(calls, []);
});

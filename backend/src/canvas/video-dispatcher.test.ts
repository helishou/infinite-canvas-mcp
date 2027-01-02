import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CanvasEngineClient } from "./engine-client.js";
import { prepareCanvasLoopRun } from "./generation-target.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { CanvasVideoDispatcher, CANVAS_VIDEO_CONCAT_MODEL } from "./video-dispatcher.js";

function fixture(t: TestContext, pending = false) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [
        { id: "source", type: "config", position: { x: 0, y: 0 }, width: 320, height: 240, metadata: {} },
        { id: "video", type: "video", position: { x: 416, y: 0 }, width: 340, height: 190, metadata: { prompt: "旧提示" } },
    ], connections: [{ id: "c", fromNodeId: "source", toNodeId: "video" }] });
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "local", kind: "comfyui", models: [{ name: "movie", workflowRouting: { text: "movie.json", single: "movie.json", multi: "movie.json" } }] }] });
    let calls = 0;
    let lastValues: Record<string, unknown> = {};
    let available = !pending;
    const remoteCancels: string[] = [];
    // ComfyUI channels now run on the independent engine. Keep scheduling,
    // task receipts, archive import and canvas writes real; fake only its I/O.
    t.mock.method(CanvasEngineClient.prototype, "modelInfo", async (id: string) => ({
        id, fields: [], mediaInputs: { images: [], videos: [], audios: [] },
    }));
    t.mock.method(CanvasEngineClient.prototype, "createVideo", async (request: { fields: Record<string, unknown> }) => {
        lastValues = request.fields;
        return { taskId: `video-${++calls}` };
    });
    t.mock.method(CanvasEngineClient.prototype, "waitVideo", async (_id: string, options?: { signal?: AbortSignal }) => {
        if (!available) return new Promise((_resolve, reject) => {
            const signal = options?.signal;
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return { status: "succeeded", media: [{ url: "video.mp4", mime_type: "video/mp4", filename: "video.mp4" }] };
    });
    t.mock.method(CanvasEngineClient.prototype, "fetchMedia", async (url: string) => {
        assert.equal(url, "video.mp4");
        return new Response(Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"), { headers: { "content-type": "video/mp4" } });
    });
    t.mock.method(CanvasEngineClient.prototype, "cancellationReceipt", async (id: string, send = false) => {
        remoteCancels.push(`${send ? "POST" : "GET"} ${id}`);
        return { state: "gateway_cancelled", message: "isolated gateway acknowledged", gatewayStatus: "cancelled", gatewayRecorded: false };
    });
    // start() 会读 getConfig 取字段名，用于把实际提交参数记进生成日志；
    // 与 get 返回同一份配置，避免两处对工作流元数据的认知不一致。
    const workflowConfig = { title: "movie", backend: "", operation: "", description: "", fields: [] };
    const workflows = {
        get: async () => ({ workflow: {}, config: workflowConfig }),
        getConfig: () => workflowConfig,
    };
    const dispatcher = new CanvasVideoDispatcher(stores, workflows as never, { cancel: () => {} } as never);
    const input = { projectId: "p", nodeId: "video", sourceNodeId: "source", model: "local::movie", prompt: "电影", size: "1920x1080", seconds: "8", resolution: "1080p", params: { ratio: "16:9", generateAudio: true, watermark: false }, clientTaskId: "outer" };
    const node = (id: string) => (db.getCanvasProject("p")!.nodes as Array<Record<string, any>>).find((item) => item.id === id)!;
    return { db, stores, dispatcher, input, node, calls: () => calls, lastValues: () => lastValues,
        remoteCancels: () => remoteCancels, releaseResult: () => { available = true; } };
}

async function settle(db: BackendDatabase, id = "outer") {
    for (let index = 0; index < 500 && ["queued", "running"].includes(db.getTask(id)!.status); index++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(!["queued", "running"].includes(db.getTask(id)!.status), `video task ${id} did not settle`);
}

test("普通 Comfy 视频绑定父任务，结果经 ops 原地回写并保留运行中布局", async (t) => {
    const { db, stores, dispatcher, input, node, calls } = fixture(t);
    dispatcher.start(input);
    assert.equal(node("video").metadata.runtimeTaskId, "outer");
    assert.equal(node("source").metadata.runtimeTaskId, "outer");
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_node", id: "video", patch: { position: { x: 900, y: 500 }, width: 777, height: 333 } }]);
    await settle(db);
    assert.equal(calls(), 1);
    assert.equal(db.getTask("outer")!.status, "succeeded");
    assert.deepEqual(db.listGenerationLogs({ runtimeTaskId: "outer" })[0]?.params.generationSettings, { ratio: "16:9", generateAudio: true, watermark: false, size: "1920x1080", seconds: "8", resolution: "1080p", executor: "engine" });
    const stored = stores.media.meta(node("video").metadata.storageKey)!;
    assert.equal(stored.mimeType, "video/mp4");
    assert.equal(node("video").metadata.content, stores.media.url(stored));
    assert.deepEqual(node("video").position, { x: 900, y: 500 });
    assert.equal(node("video").width, 777);
    assert.equal(node("source").metadata.status, "success");
    assert.equal((db.getCanvasProject("p")!.nodes as unknown[]).length, 2);
    assert.ok(db.readCanvasChanges("p", 0).commits.some((commit) => commit.operationId === "video-task-result:outer"));
});

test("H3 续写注入的裸 model 键字段值必须合并进执行器输入（用户从未自定义字段时注入点只有裸键）", async (t) => {
    const { db, dispatcher, input, lastValues } = fixture(t);
    const injected = { resume_prev: true, prev_video: "/media/prev.mp4", latent_save: true, latent_prev_task: "prev-run" };
    dispatcher.start({ ...input, params: { ...input.params, selectedVideoModelFieldValues: { "local::movie": injected } } });
    await settle(db);
    assert.equal(lastValues().resume_prev, true);
    assert.equal(lastValues().latent_save, true);
    assert.equal(lastValues().latent_prev_task, "prev-run");
    assert.equal(lastValues().prev_video, "/media/prev.mp4");
    // UI 持久化的 `model::workflow` 键优先级高于裸 model 兜底键。
    const ui = { ...input, params: { ...input.params, selectedVideoModelFieldValues: { "local::movie": injected, "local::movie::movie": { latent_save: false } } } };
    assert.equal(dispatcher.generationSettings(ui).latent_save, false);
});

test("ordinary video cancelled before POST releases the slot and may be retried", async t => {
    const { db, dispatcher, input, node, calls, remoteCancels } = fixture(t);
    dispatcher.start(input);
    assert.equal(dispatcher.cancel("outer").status, "cancelled");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls(), 0);
    assert.deepEqual(remoteCancels(), []);
    assert.equal(db.listGenerationLogs({ runtimeTaskId: "outer" })[0]?.status, "cancelled");
    assert.equal(node("video").metadata.status, "cancelled");
    assert.equal(node("video").metadata.runtimeTaskId, undefined);
    assert.equal(node("video").metadata.recoverableVideoTaskId, undefined);
    const retried = dispatcher.retry(db.getTask("outer")!);
    assert.match(retried.id, /^canvas-video-retry-/);
    assert.equal(node("video").metadata.runtimeTaskId, retried.id);
    await settle(db, retried.id);
    assert.equal(calls(), 1);
    assert.equal(db.getTask(retried.id)?.status, "succeeded");
});

test("explicit paid video stop forwards only the original receipt, releases the canvas and never recovers or resubmits it", async t => {
    const { db, dispatcher, input, node, calls, remoteCancels, releaseResult } = fixture(t, true);
    dispatcher.start(input);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls(), 1);
    assert.equal(dispatcher.cancel("outer").status, "cancelled");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.listGenerationLogs({ runtimeTaskId: "outer" })[0]?.status, "cancelled");
    const cancelled = db.getTask("outer")!;
    assert.equal(cancelled.status, "cancelled");
    assert.notEqual(cancelled.result?.engineSubmissionPending, true);
    assert.equal(cancelled.result?.submissionReviewDisposition, "released_cancelled");
    assert.equal(node("video").metadata.status, "cancelled");
    assert.equal(node("video").metadata.runtimeTaskId, undefined);
    assert.equal(node("source").metadata.runtimeTaskId, undefined);
    assert.equal(node("video").metadata.recoverableVideoTaskId, undefined);
    releaseResult();
    dispatcher.resume(cancelled);
    await dispatcher.reclaim(cancelled.id);
    await dispatcher.restoreParked(cancelled, true);
    assert.deepEqual(remoteCancels(), ["POST video-1"]);
    assert.equal(calls(), 1, "no automatic second generation");
    assert.equal(db.getTask("outer")?.status, "cancelled");
    assert.equal(node("video").metadata.status, "cancelled");
    const retry = dispatcher.retry(cancelled); // explicit new user request, after local stop
    await settle(db, retry.id);
    assert.equal(calls(), 2);
    assert.equal(db.getTask(retry.id)?.status, "succeeded");
});

test("视频恢复只认原绑定；已成功子任务直接采用，不二次运行工作流", async (t) => {
    const { db, stores, dispatcher, input, node, calls } = fixture(t);
    // Archived direct-workflow jobs keep their original routing hint.
    const task = stores.tasks.create("resume", "canvas-video", { ...input, comfyUrl: "http://legacy.invalid", clientTaskId: undefined }, {});
    stores.tasks.create("video-workflow-child-resume", "workflow", {}, {});
    stores.tasks.update("video-workflow-child-resume", { status: "succeeded", result: { media: [{ url: "resumed.mp4", mimeType: "video/mp4" }] } });
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_node", id: "video", metadata: { runtimeTaskId: "resume", status: "loading" } }], { runtimeWrite: true });
    dispatcher.resume(task);
    await settle(db, "resume");
    assert.equal(calls(), 0);
    assert.equal(node("video").metadata.content, "resumed.mp4");
    const orphan = stores.tasks.create("orphan", "canvas-video", { ...input, clientTaskId: undefined }, {});
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_node", id: "video", metadata: { runtimeTaskId: "new" } }], { runtimeWrite: true });
    dispatcher.resume(orphan);
    assert.equal(db.getTask("orphan")!.status, "failed");
    assert.equal(node("video").metadata.runtimeTaskId, "new");
});

test("视频拼接也使用 canvas-video 父任务和固定子任务 ID", async (t) => {
    const { db, stores, input, node } = fixture(t);
    const media = stores.media.store(Buffer.from("video"), { name: "clip.mp4", mimeType: "video/mp4", category: "input" });
    let childId = "";
    const concat = { run: (_videos: string[], _output: string, _edge: unknown, id: string, parent: string) => {
        childId = id; stores.tasks.create(id, "video-concat", {}, { parentTaskId: parent });
        return stores.tasks.update(id, { status: "succeeded", result: { media: { url: "joined.mp4", mimeType: "video/mp4" } } });
    }, cancel: () => {} };
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, concat as never);
    dispatcher.start({ ...input, model: CANVAS_VIDEO_CONCAT_MODEL, videoReferences: [{ storageKey: media.storageKey }] });
    await settle(db);
    assert.equal(childId, "video-concat-child-outer");
    assert.equal(node("video").metadata.content, "joined.mp4");
});

test("从 MCP 配置节点触发视频时先创建唯一结果节点再绑定任务", async (t) => {
    const { db, stores, dispatcher, input } = fixture(t);
    dispatcher.start({ ...input, nodeId: "source", sourceNodeId: undefined, clientTaskId: "config-video" });
    await settle(db, "config-video");
    const project = db.getCanvasProject("p")!;
    const nodes = project.nodes as Array<Record<string, any>>;
    const output = nodes.find((node) => node.id === "video-config-video");
    assert.equal(output?.type, "video");
    assert.equal(output?.metadata?.status, "success");
    assert.equal(output?.metadata?.content, stores.media.url(stores.media.meta(output!.metadata.storageKey)!));
    assert.equal(nodes.length, 3);
    assert.ok(stores.tasks.get("config-video"));
});

test("智能循环视频轮次各有独立节点，重跑保留旧媒体并复用节点", async (t) => {
    const { db, stores, dispatcher, input, node } = fixture(t);
    stores.projects.applyOperations("p", Number(stores.projects.get("p")!.revision || 0), [
        { type: "add_node", id: "loop", nodeType: "loop", title: "循环", position: { x: -480, y: 0 }, width: 380, height: 320, metadata: {} },
    ], { runtimeWrite: true });
    const plan = prepareCanvasLoopRun(stores, { projectId: "p", loopNodeId: "loop", runId: "video-fixture", mode: "video", totalRounds: 2, roundInputNodeIds: [[], []] });
    const round = (index: number) => ({ nodeId: plan.slotNodeIds[index], sourceNodeId: plan.slotNodeIds[index],
        loopOutput: { loopNodeId: "loop", roundIndex: index + 1, slotIndex: index, slotNodeId: plan.slotNodeIds[index], outputGroupId: plan.outputGroupId, totalRounds: 2 } });
    const base = { ...input, ...round(0) };
    dispatcher.start({ ...base, clientTaskId: "round-1" });
    dispatcher.start({ ...base, clientTaskId: "round-2", ...round(1) });
    await Promise.all([settle(db, "round-1"), settle(db, "round-2")]);
    const slots = (db.getCanvasProject("p")!.nodes as Array<Record<string, any>>).filter((item) => item.type !== "group" && item.metadata?.loopOutputSlot);
    assert.equal(slots.length, 2);
    const groups = (db.getCanvasProject("p")!.nodes as Array<Record<string, any>>).filter((item) => item.type === "group" && item.metadata?.loopOutputGroup);
    assert.equal(groups.length, 1);
    assert.deepEqual(new Set(groups[0].metadata.groupSlots), new Set(slots.map((item) => item.id)));
    assert.ok(slots.every((item) => item.metadata.groupId === groups[0].id));
    assert.equal(node("video").metadata.runtimeTaskId, undefined);
    const first = slots.find((item) => item.metadata.loopRoundIndex === 1)!;
    assert.equal(first.metadata.status, "success");
    dispatcher.start({ ...base, clientTaskId: "round-1-again" });
    await settle(db, "round-1-again");
    const rerun = (db.getCanvasProject("p")!.nodes as Array<Record<string, any>>).filter((item) => item.type !== "group" && item.metadata?.loopOutputSlot);
    assert.equal(rerun.length, 2);
    assert.equal(rerun.find((item) => item.metadata.loopRoundIndex === 1)?.id, first.id);
    assert.equal(rerun.find((item) => item.metadata.loopRoundIndex === 1)?.metadata.loopOutputHistory?.length, 1);
    const retried = dispatcher.retry(db.getTask("round-1")!);
    await settle(db, retried.id);
    const afterRetry = (db.getCanvasProject("p")!.nodes as Array<Record<string, any>>).filter((item) => item.type !== "group" && item.metadata?.loopOutputSlot);
    assert.equal(afterRetry.length, 2);
    assert.equal(afterRetry.find((item) => item.metadata.loopRoundIndex === 1)?.metadata.loopOutputHistory?.length, 2);
});

test("new video commands reject removed or ambiguous configured model before any engine POST", t => {
    const f = fixture(t);
    const config = f.stores.settings.get("ai.config") as { channels: Array<Record<string, unknown>> };
    f.stores.settings.set("ai.config", { ...config, channels: [...config.channels, { id: "other", kind: "local", baseUrl: "http://127.0.0.1:9999", models: [{ name: "movie", capability: "video" }] }] });
    assert.throws(() => f.dispatcher.start({ ...f.input, model: "movie", clientTaskId: "ambiguous" }), { code: "MODEL_AMBIGUOUS" });
    assert.throws(() => f.dispatcher.start({ ...f.input, model: "local::removed", clientTaskId: "removed" }), { code: "MODEL_NOT_FOUND" });
    assert.equal(f.calls(), 0);
    assert.equal(f.stores.tasks.get("ambiguous"), null);
});

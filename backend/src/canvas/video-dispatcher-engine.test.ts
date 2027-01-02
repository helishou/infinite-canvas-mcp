import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { H3ChildMedia } from "./h3-child-media.js";
import { videoModelReferences } from "./h3-video-request.js";
import test from "node:test";

import { H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER } from "@basketikun/canvas-agent/drama/video-resolution";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { CanvasEngineClient } from "./engine-client.js";

const MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

/** 假引擎：模型详情 + 异步视频任务 + 带鉴权的媒体下载。 */
async function startFakeEngine(seen: Array<Record<string, unknown>>, dimensions: Record<string, unknown> = {}, beforePinned?: () => void, taskState?: { video: string; receipt: string }, streamMode?: "latent" | "video") {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const json = (status: number, body: unknown) => {
                const text = JSON.stringify(body);
                res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            const authorized = String(req.headers.authorization ?? "") === "Bearer t0ken";
            if (url.pathname === "/v1/canvas-video-stream") return json(200, { continuationMode: streamMode ?? "video" });
            if(decodeURIComponent(url.pathname)==="/api/runs/task:engine-old")return json(200,{taskId:"engine-old",status:"succeeded",continuation:{saved:streamMode==="latent"||dimensions.exported===true}});
            if (url.pathname.startsWith("/v1/models/")) {
                return json(200, {
                    id: "custom/pipe.json", title: "视频管线", run_target: "local",
                    fields: [
                        { id: "prompt", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true },
                        { id: "image1", node: "2", input: "image", name: "首帧", type: "image" },
                        { id: "video1", node: "3", input: "file", name: "参考视频", type: "text" },
                    ],
                    output_nodes: ["9"],
                    execution_only: { allowed: true, textCalls: 0 },
                    ...dimensions,
                    image_input: { counts: [0, 1], field_ids: ["image1"] },
                    media_inputs: { images: ["image1"], videos: ["video1"], audios: [] },
                });
            }
            if (["/v1/videos/pinned", "/v1/videos/pinned-continuation"].includes(url.pathname) && req.method === "POST") {
                seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                beforePinned?.();
                if (!dimensions.workflow_revision || seen.at(-1)?.expected_workflow_revision !== dimensions.workflow_revision) return json(409, { error: "wrong pin" });
                return json(202, { id: "engine-video-1", workflow_revision: dimensions.workflow_revision });
            }
            if (["/v1/videos", "/v1/videos/continuation"].includes(url.pathname) && req.method === "POST") {
                seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                if (dimensions.rejectPng === true) return json(400, { error: { message: "png chunk too big" } });
                return json(202, { id: "engine-video-1", object: "video", status: "queued" });
            }
            if (taskState && url.pathname === "/v1/tasks/engine-video-1") {
                return json(200, { id: "engine-video-1", status: taskState.receipt });
            }
            if (url.pathname === "/v1/videos/engine-video-1") {
                if (taskState) return json(200, { id: "engine-video-1", status: taskState.video, error: "generation ended" });
                return json(200, {
                    id: "engine-video-1", object: "video", status: "succeeded", progress: 1,
                    urls: [`http://127.0.0.1:${(server.address() as { port: number }).port}/media/video%3Aabc`],
                    media: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/media/video%3Aabc`, storage_key: "video:abc", mime_type: "video/mp4", filename: "o.mp4", duration_ms: 7_000 }],
                });
            }
            if (url.pathname === "/media/video%3Aabc") {
                if (!authorized) return json(401, { error: { message: "鉴权失败" } });
                res.writeHead(200, { "content-type": "video/mp4", "content-length": String(MP4.length) });
                return res.end(MP4);
            }
            return json(404, { error: { message: "not found" } });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function makeDispatcher(engineUrl?: string) {
    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    if (engineUrl) stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: engineUrl, apiKey: "t0ken" }] });
    stores.tasks.create("canvas-video-parent", "canvas-video", {}, {});
    stores.tasks.update("canvas-video-parent", { status: "running" });
    const dispatcher = new CanvasVideoDispatcher(
        stores,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        engineUrl ? new CanvasEngineClient(engineUrl, "t0ken") : undefined,
    );
    return { db, stores, dispatcher };
}

test.skip("TODO(引擎渠道): 视频分发：走 /v1/videos 异步协议，字段与媒体槽由引擎提供，产物入库为画布媒体", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen);
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const plan = {
            kind: "workflow" as const,
            workflow: "custom/pipe.json",
            input: {
                projectId: "p", nodeId: "n", model: "ch1::custom/pipe.json",
                prompt: "镜头推进", seconds: "6.5", size: "1280x720",
                references: [], videoReferences: [], audioReferences: [],
                params: { 步数: 8 },
            },
        };
        const media = await (dispatcher as unknown as {
            dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>>;
        }).dispatchVideoViaEngine(plan, "canvas-video-parent");

        assert.equal(media.mimeType, "video/mp4");
        assert.match(String(media.storageKey), /^(video|output):/);
        assert.deepEqual(await stores.media.read(String(media.storageKey)), MP4, "产物应真的落在画布媒体库");

        assert.equal(seen.length, 1);
        assert.equal(seen[0].model, "custom/pipe.json");
        assert.equal(seen[0].prompt, "镜头推进");
        assert.equal(seen[0].seconds, "6.5", "秒数透传给引擎，由它按 durationTarget 注入");
        assert.equal(seen[0].size, "1280x720");
        assert.equal((seen[0].fields as Record<string, unknown>).步数, 8, "手填字段原样透传");
        assert.equal((seen[0].fields as Record<string, unknown>).prompt, "镜头推进");
    } finally {
        db.close();
        await fake.close();
    }
});

test("Tela continuation uploads only the last 39 frames and crops the locked prefix before returning", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const revision = "v1:" + "a".repeat(64);
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [], workflow_revision: revision });
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    const source = stores.media.store(Buffer.from("selected source mp4"), { mimeType: "video/mp4", category: "output", durationMs: 5_000 });
    const sourceSha256 = stores.media.meta(source.storageKey)!.sha256;
    const trimCalls: Array<{ storageKey: string; start: number; end: number; clientTaskId: string }> = [];
    const tailBytes = Buffer.from("last 39 frames of source");
    const croppedBytes = Buffer.from("cropped generated suffix");
    // 与真实 VideoConcatBackend.trim 同一任务身份契约：同 ID 不同输入必须拒绝，
    // 否则同一父任务「裁源片尾 + 裁输出前缀」两次裁切会撞 ID 并退回未裁前缀的原始输出。
    (dispatcher as unknown as { concat: { trim: (...args: unknown[]) => Promise<unknown> } }).concat.trim = async (storageKey, start, end, clientTaskId, parentTaskId) => {
        trimCalls.push({ storageKey: String(storageKey), start: Number(start), end: Number(end), clientTaskId: String(clientTaskId) });
        const existing = stores.tasks.get(String(clientTaskId));
        if (existing && (existing.kind !== "video-trim" || existing.input.storageKey !== storageKey
            || existing.params.start !== start || existing.params.end !== end || existing.params.parentTaskId !== parentTaskId)) {
            throw new Error("视频裁剪任务 ID 已用于不同输入");
        }
        if (existing) return existing;
        const isTail = String(storageKey) === source.storageKey;
        const trimmed = stores.media.store(isTail ? tailBytes : croppedBytes, { mimeType: "video/mp4", category: "output", durationMs: isTail ? 39 / 24 * 1000 : 5_000 });
        const task = stores.tasks.create(String(clientTaskId), "video-trim", { storageKey }, { start, end, parentTaskId });
        stores.tasks.update(task.id, { status: "succeeded", result: { media: { storageKey: trimmed.storageKey, url: stores.media.url(trimmed), mimeType: "video/mp4", durationMs: trimmed.durationMs } } });
        return task;
    };
    try {
        const media = await (dispatcher as unknown as { dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>> })
            .dispatchVideoViaEngine({ kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" }, input: {
                model: "ch1::tela-h3", prompt: "continue the selected shot", seconds: "5", size: "1280x704", executionOnly: true,
                continuation: { saveLatent: false, source: { storageKey: source.storageKey, url: stores.media.url(source) } },
            } }, "canvas-video-parent");
        assert.equal(seen.length, 1);
        const continuation = seen[0].continuation as Record<string, unknown>;
        assert.equal(continuation.mode, "video");
        assert.equal(continuation.save_latent, false);
        assert.equal(continuation.source_sha256, createHash("sha256").update(tailBytes).digest("hex"));
        assert.notEqual(continuation.source_sha256, sourceSha256, "fingerprint is of the uploaded 39-frame tail, not the whole archive");
        assert.equal(continuation.source_frames, 39);
        assert.equal(continuation.source_video, `data:video/mp4;base64,${tailBytes.toString("base64")}`);
        assert.equal(seen[0].expected_workflow_revision, revision);
        assert.equal(trimCalls.length, 2, "source tail trim + output prefix crop");
        assert.equal(trimCalls[0].start, 5 - 39 / 24, ":39:tail locks the last 39 frames of the predecessor");
        assert.equal(trimCalls[0].end, 5);
        assert.equal(trimCalls[1].start, 39 / 24, "output locked prefix is removed from the formal result");
        assert.equal(trimCalls[1].end, 7);
        assert.notEqual(media.storageKey, trimCalls[1].storageKey, "the locked prefix output is retained separately from the formal result");
        assert.notEqual(trimCalls[0].clientTaskId, trimCalls[1].clientTaskId, "source tail trim and output prefix crop must not share a trim task ID");
        assert.deepEqual(await stores.media.read(String(media.storageKey)), croppedBytes, "formal result is the cropped output, never the raw video that still carries the locked prefix");
        assert.equal(stores.tasks.events("canvas-video-parent").some(event => event.type === "tela_video_continuation_source_tail_trim"), true);
        assert.equal(stores.tasks.events("canvas-video-parent").some(event => event.type === "tela_video_continuation_ready"), true);
    } finally { db.close(); await fake.close(); }
});

test("Tela 入边非视频续接时，出边 saveLatent 播种不构造无源续接，按普通提交下发", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [] });
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        // 混合边界：当前段出边开启视频续接（ComfyUI 潜变量链的首段播种 saveLatent），
        // 但入边是尾帧参考/硬切，没有 predecessor source。旧实现把任何 continuation 都当成
        // Tela extend，因缺源直接抛 “requires the selected predecessor MP4”，整批在制作台失败。
        const media = await (dispatcher as unknown as { dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>> })
            .dispatchVideoViaEngine({ kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" }, input: {
                model: "ch1::tela-h3", prompt: "tail-frame shot", seconds: "5", size: "1280x704", executionOnly: true,
                continuation: { saveLatent: true },
            } }, "canvas-video-parent");
        assert.ok(media);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].continuation, undefined, "无入边源时不得下发 mode:video 续接块");
        assert.equal(stores.tasks.events("canvas-video-parent").some(event => event.type === "tela_video_continuation_source_tail_trim"), false);
    } finally { db.close(); await fake.close(); }
});

test("Tela dispatch tolerates an outgoing latent_save export flag without a predecessor", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [] });
    const { db, dispatcher } = makeDispatcher(fake.url);
    try {
        const dispatch = (fieldValues: Record<string, unknown>) => (dispatcher as unknown as {
            dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>>;
        }).dispatchVideoViaEngine({
            kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" },
            input: { model: "ch1::tela-h3", prompt: "tail-frame only", seconds: "5", size: "1280x704",
                params: { selectedVideoModelFieldValues: { "ch1::tela-h3": fieldValues } } },
        }, "canvas-video-parent");
        // 本段出站「视频续写到下一段」只导出 latent (latent_save)，不是本段输入。
        await dispatch({ latent_save: true });
        assert.equal(seen.length, 1);
        assert.equal(seen[0].continuation, undefined);
        // 上一段潜变量 / 上一段视频才是 Tela 消费不了的输入，仍应在提交前报错。
        await assert.rejects(() => dispatch({ latent_prev_task: "prev-run" }), /Tela H3 直连不支持/);
        await assert.rejects(() => dispatch({ prev_video: "/media/prev.mp4" }), /Tela H3 直连不支持/);
    } finally { db.close(); await fake.close(); }
});

test("引擎视频分发：只有 width/height 时也按标准 size 下发，让工作流派生出对应 megapixels", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen);
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const plan = {
            kind: "engine" as const,
            workflow: "custom/pipe.json",
            engine: { baseUrl: fake.url, token: "t0ken", model: "custom/pipe.json" },
            input: {
                projectId: "p", nodeId: "n", model: "ch1::custom/pipe.json",
                prompt: "镜头推进", seconds: "4",
                references: [], videoReferences: [], audioReferences: [],
                params: { width: 864, height: 480 },
            },
        };
        await (dispatcher as unknown as {
            dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>>;
        }).dispatchVideoViaEngine(plan, "canvas-video-parent");
        assert.equal(seen.length, 1);
        assert.equal(seen[0].size, "864x480", "宽高转成标准 size，驱动引擎 size_option 与 megapixels.derive");
        assert.equal((seen[0].fields as Record<string, unknown>).width, 864, "原字段仍保留给有 width/height 字段的工作流");
    } finally {
        db.close();
        await fake.close();
    }
});

test("已保存的 H3 宽高使用引擎声明的字段，同时驱动标准 size（本地和远程渠道协议一致）", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { standard_params: { roles: [
        { role: "width", bound: true, field: "canvas_w" },
        { role: "height", bound: true, field: "canvas_h" },
    ] } });
    const { db, dispatcher } = makeDispatcher(fake.url);
    try {
        for (const [channel, width, height] of [["engine-local", 1620, 900], ["engine-remote", 1080, 1920]] as const) {
            const model = `${channel}::custom/pipe.json`;
            const plan = {
                kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "custom/pipe.json" },
                input: { projectId: "p", nodeId: "n", model, prompt: "Synthetic",
                    params: { width: 864, height: 480, canvasBinding: { segmentId: "saved-clip" }, selectedVideoModelFieldValues: {
                        [`${model}::custom/pipe.json`]: { canvas_w: width, canvas_h: height },
                    } },
                },
            };
            await (dispatcher as unknown as { dispatchVideoViaEngine: (plan: unknown, id: string) => Promise<unknown> })
                .dispatchVideoViaEngine(plan, "canvas-video-parent");
            assert.equal(seen.at(-1)?.size, `${width}x${height}`);
            assert.deepEqual([(seen.at(-1)?.fields as Record<string, unknown>).canvas_w, (seen.at(-1)?.fields as Record<string, unknown>).canvas_h], [width, height]);
        }
    } finally {
        db.close();
        await fake.close();
    }
});

test.skip("TODO(引擎渠道): 视频分发：未配置引擎时 plan 不进入引擎分支", () => {
    const { db, dispatcher } = makeDispatcher(undefined);
    try {
        const hasClient = (dispatcher as unknown as { engineClient?: unknown }).engineClient;
        assert.equal(hasClient, undefined);
    } finally {
        db.close();
    }
});

test("H3 顶层档位与旧工作流宽高冲突时，最终 JSON 的同名字段和映射字段都不得降回 480p", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, {
        fields: [
            { id: "resolution_w", node: "1", input: "width", name: "主宽度", type: "number" },
            { id: "resolution_h", node: "1", input: "height", name: "主高度", type: "number" },
            { id: "old_preset", node: "1", input: "size_option", name: "旧档", options: ["864x480"], type: "dropdown" },
            { id: "preset_on", node: "1", input: "use_custom_resolution", name: "自定义分辨率", type: "boolean" },
            { id: "steps", node: "2", input: "steps", name: "采样步数", type: "number" },
        ],
        standard_params: { roles: [
            { role: "width", bound: true, field: "resolution_w" },
            { role: "height", bound: true, field: "resolution_h" },
            { role: "size_option", bound: true, field: "old_preset" },
        ] },
    });
    const { db, dispatcher } = makeDispatcher(fake.url);
    try {
        for (const [width, height] of [[1920, 1088], [1088, 1920], [1600, 896], [896, 1600]]) {
            await (dispatcher as unknown as { dispatchVideoViaEngine: (plan: unknown, id: string) => Promise<unknown> })
                .dispatchVideoViaEngine({
                    kind: "engine",
                    engine: { baseUrl: fake.url, token: "t0ken", model: "custom/pipe.json" },
                    input: { model: "ch1::custom/pipe.json", prompt: "Synthetic", seconds: "7", size: `${width}x${height}`,
                        params: { mode: "ref2va", duration: 7, width: 864, height: 480, canvasBinding: { segmentId: "h3-fixture" },
                            selectedVideoModelFieldValues: {
                                "ch1::custom/pipe.json::custom/pipe.json": { width: 864, height: 480, resolution_w: 864, resolution_h: 480, old_preset: "864x480", preset_on: false, steps: 11 },
                            },
                        },
                    },
                }, "canvas-video-parent");
            const request = seen.at(-1)!;
            const field = request.fields as Record<string, unknown>;
            assert.equal(request.size, `${width}x${height}`);
            assert.equal(request.seconds, "7");
            assert.deepEqual([field.width, field.height, field.resolution_w, field.resolution_h], [width, height, width, height]);
            assert.equal(field.old_preset, undefined);
            assert.equal(field.preset_on, true);
            assert.equal(field.steps, 11);
        }
    } finally { db.close(); await fake.close(); }
});

test("画布当前/全局已保存档位、打开尺寸开关和重试冻结，普通工作流仍原样提交", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, {
        fields: [
            { id: "canvas_w", node: "1", input: "width", name: "Width", type: "number" },
            { id: "canvas_h", node: "1", input: "height", name: "Height", type: "number" },
            { id: "choose_custom", node: "1", input: "custom_resolution", name: "自定义分辨率", type: "boolean" },
            { id: "preset", node: "1", input: "size_option", name: "旧尺寸", type: "dropdown" },
        ],
        standard_params: { roles: [
            { role: "width", bound: true, field: "canvas_w" }, { role: "height", bound: true, field: "canvas_h" },
            { role: "size_option", bound: true, field: "preset" },
        ] },
    });
    const { db, stores, dispatcher } = makeDispatcher();
    const model = "ch1::custom/pipe.json";
    stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: fake.url, apiFormat: "openai", apiKey: "t0ken" }] });
    const settle = async (id: string) => {
        for (let i = 0; i < 400; i++) {
            const task = stores.tasks.get(id);
            if (task && ["succeeded", "failed", "cancelled"].includes(task.status)) {
                assert.equal(task.status, "succeeded", task.error);
                return task;
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw new Error(`任务未结束：${id}`);
    };
    try {
        const old = { canvas_w: 864, canvas_h: 480, choose_custom: false, preset: "480p" };
        const log = stores.logs.create({
            projectId: "p", nodeId: "node", segmentId: "s", status: "running", platform: "selected-video-model",
            runtimeTaskId: "h3-first", params: { generationSettings: { width: 864, height: 480 }, submission: { original: true } },
            references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: [],
        });
        const params = {
            canvasBinding: { segmentId: "s", generationLogId: log.id }, parentTaskId: "h3-parent",
            selectedVideoModelFieldValues: { [model]: { ...old, canvas_w: 1088, canvas_h: 1920, [H3_EXPLICIT_WORKFLOW_SIZE]: true } },
        };
        const first = await settle(dispatcher.start({ model, prompt: "Synthetic", clientTaskId: "h3-first", params }).taskId);
        const retried = await settle(dispatcher.retry(first).id);
        assert.notEqual(retried.id, first.id);
        assert.equal(seen.length, 2);
        for (const item of seen) {
            assert.equal(item.size, "1088x1920");
            const fields = item.fields as Record<string, unknown>;
            assert.deepEqual([fields.canvas_w, fields.canvas_h, fields.choose_custom, fields.preset], [1088, 1920, true, undefined]);
            assert.equal(fields[H3_EXPLICIT_WORKFLOW_SIZE], undefined);
        }
        const receipt = stores.tasks.events(retried.id).find(event => event.type === "engine_submitted");
        assert.deepEqual(receipt?.payload?.requestedVideoSize, { width: 1088, height: 1920 });
        const attempt = stores.tasks.events(retried.id).find(event => event.type === "engine_video_request");
        assert.ok(attempt?.payload.requestId);
        assert.equal(receipt?.payload.requestId, attempt.payload.requestId);
        assert.deepEqual(attempt.payload.effectiveSize, { width: 1088, height: 1920, size: "1088x1920" });
        const history = stores.logs.get(log.id);
        assert.equal(history?.runtimeTaskId, "h3-first", "新任务不能改写历史的 attempt");
        assert.deepEqual(history?.params.submission, { original: true });
        assert.deepEqual(history?.params.requestedVideoSize, { width: 1088, height: 1920 });
        assert.equal((history?.params.generationSettings as Record<string, unknown>).height, 1920);

        await settle(dispatcher.start({ model, prompt: "Ordinary Smart", size: "1920x1088", params: {
            selectedVideoModelFieldValues: { [model]: old },
        } }).taskId);
        assert.equal(seen.length, 3);
        assert.equal(seen[2].size, "1920x1088");
        const fields = seen[2].fields as Record<string, unknown>;
        assert.deepEqual([fields.canvas_w, fields.canvas_h, fields.choose_custom, fields.preset], [864, 480, false, "480p"]);
    } finally { db.close(); await fake.close(); }
});

test("source seconds own model overrides at the real HTTP boundary; plain canvas retains its model field values", async () => {
    const seen: Array<Record<string, any>> = [];
    const fake = await startFakeEngine(seen, { standard_params: { roles: [
        { role: "duration", field: "clip_time", bound: true }, { role: "frames", field: "latent_frames", bound: true },
    ] }, fields: [{ id: "clip_time", input: "value", type: "number", min: 1, max: 12 }] });
    const { db, dispatcher } = makeDispatcher(fake.url);
    try {
        const model = "test::custom/pipe.json";
        const run = (sourceClipTiming: boolean, seconds: string) => (dispatcher as any).dispatchVideoViaEngine({
            kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "custom/pipe.json" },
            input: { model, prompt: "fixture", seconds, sourceClipTiming, params: { duration: Number(seconds), selectedVideoModelFieldValues: {
                [model]: { seconds: 9, duration: 9, clip_time: 9, latent_frames: 222, quality: 3 },
            } } },
        }, "canvas-video-parent");
        await run(true, "5");
        await run(true, "8");
        await run(false, "5");
        assert.deepEqual(seen.map(req => req.seconds), ["5", "8", "5"]);
        for (const req of seen.slice(0, 2)) {
            for (const alias of ["duration", "seconds", "clip_time", "latent_frames"]) assert.ok(!(alias in req.fields), alias);
            assert.equal(req.fields.quality, 3);
        }
        assert.equal(seen[2].fields.clip_time, 9);
        assert.equal(seen[2].fields.latent_frames, 222);
        await assert.rejects(run(true, "13"), /超出.*支持范围/);
        assert.equal(seen.length, 3, "no submission when the model cannot accept authored seconds");
    } finally { db.close(); await fake.close(); }
});

test("engine pins: store only an accepted revision, never switch frozen inputs or fall back to an unpinned POST", async () => {
    const revision = "v1:" + "9".repeat(64);
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { workflow_revision: revision });
    const { stores, db, dispatcher } = makeDispatcher(fake.url);
    const run = (expectedWorkflowRevision?: string) => (dispatcher as unknown as {
        dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<unknown>;
    }).dispatchVideoViaEngine({ kind: "engine", engine: { model: "custom/pipe.json", baseUrl: fake.url, token: "t0ken" },
        input: { model: "ch1::custom/pipe.json", prompt: "frame", ...(expectedWorkflowRevision ? {
            workflowRevisionPin: { model: "ch1::custom/pipe.json", baseUrl: fake.url, revision: expectedWorkflowRevision },
        } : {}) } }, "canvas-video-parent");
    try {
        await assert.rejects(run("v1:" + "8".repeat(64)), /未提交/);
        assert.equal(seen.length, 0);
        await run();
        assert.equal(seen.length, 1);
        assert.equal(seen[0].expected_workflow_revision, revision);
        assert.equal(stores.tasks.events("canvas-video-parent").find(event => event.type === "engine_submitted")?.payload.workflowRevision, revision);
        await assert.rejects(new CanvasEngineClient(fake.url).createVideo({
            model: "custom/pipe.json", fields: {}, expectedWorkflowRevision: "v1:" + "2".repeat(64),
        }), /wrong pin/);
        assert.equal(seen.length, 2, "the rejected pinned request must never retry the legacy endpoint");
    } finally { db.close(); await fake.close(); }
});

test("engine edits after discovery reject the old POST pin without legacy fallback", async () => {
    const revision = "v1:" + "7".repeat(64);
    const state = { workflow_revision: revision };
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, state, () => { state.workflow_revision = "v1:" + "0".repeat(64); });
    const { stores, db, dispatcher } = makeDispatcher(fake.url);
    const call = () => (dispatcher as unknown as {
        dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<unknown>;
    }).dispatchVideoViaEngine({ kind: "engine", engine: { model: "custom/pipe.json", baseUrl: fake.url, token: "t0ken" },
        input: { model: "ch1::custom/pipe.json", prompt: "frame",
            workflowRevisionPin: { model: "ch1::custom/pipe.json", baseUrl: fake.url, revision } } }, "canvas-video-parent");
    try {
        await assert.rejects(call(), /WORKFLOW_REVISION_CHANGED/);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].expected_workflow_revision, revision);
        assert.ok(!stores.tasks.events("canvas-video-parent").some(event => event.type === "engine_submitted"));
        stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: fake.url + "/other" }] });
        await assert.rejects(call(), /引擎地址已变化/);
        assert.equal(seen.length, 1, "a changed queue route must not hit either engine address");
    } finally { db.close(); await fake.close(); }
});

test("Tela H3 submits references and anchor natively, observes one job and archives the MP4", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [], workflow_revision: null });
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
    const log = stores.logs.create({ projectId: "p", nodeId: "node", segmentId: "s", status: "running",
        platform: "canvas-video", runtimeTaskId: "canvas-video-parent", params: { original: true },
        references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: [] });
    const run = (size: string) => (dispatcher as unknown as {
        dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<Record<string, unknown>>;
    }).dispatchVideoViaEngine({
        kind: "engine",
        engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" },
        input: { model: "ch1::tela-h3", prompt: "Start at <Picture 1>; follow <Picture 2>.",
            seconds: "7", sourceClipTiming: true, size, params: { seconds: "2", seed: 42, taskMode: "ref2va", canvasBinding: { segmentId: "s", generationLogId: log.id } },
            references: [{ url: picture, name: "anchor", usage: "first_frame" }, { url: picture, name: "subject" }],
            videoReferences: [{ url: `data:video/mp4;base64,${MP4.toString("base64")}`, name: "motion" }] },
    }, "canvas-video-parent");
    try {
        await assert.rejects(() => run("1920x1080"), /32 的倍数/);
        assert.equal(seen.length, 0);
        const media = await run("1280x704");
        assert.equal(seen.length, 1);
        assert.deepEqual(seen[0], { model: "tela-h3", prompt: "Start at the supplied opening frame; follow <Picture 1>.", fields: {},
            images: [picture], videos: [`data:video/mp4;base64,${MP4.toString("base64")}`], first_frame: picture,
            seed: 42, seconds: 7, size: "1280x704" });
        const fingerprintEvent = stores.tasks.events("canvas-video-parent").find(e => e.type === "engine_reference_fingerprints");
        const png = Buffer.from(picture.split(",")[1], "base64");
        const fingerprint = (slot: string, mimeType: string, bytes: Buffer) =>
            ({ slot, mimeType, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        const refs = fingerprintEvent?.payload.references as Array<{ storageKey: string }>;
        assert.deepEqual(stores.logs.get(log.id)?.params.engineReferenceDiagnostics, fingerprintEvent?.payload);
        assert.equal(fingerprintEvent?.payload.requestId, stores.tasks.events("canvas-video-parent").find(e => e.type === "engine_video_request")?.payload.requestId);
        assert.deepEqual(await stores.media.read(refs[0].storageKey), png);
        assert.deepEqual(await stores.media.read(refs[1].storageKey), MP4);
        assert.deepEqual(await stores.media.read(refs[2].storageKey), png);
        assert.deepEqual(refs.map(({ storageKey, ...ref }) => ref), [
            fingerprint("images[0]", "image/png", png), fingerprint("videos[0]", "video/mp4", MP4),
            fingerprint("first_frame", "image/png", png),
        ]);
        assert.deepEqual(await stores.media.read(String(media.storageKey)), MP4);
        assert.equal(stores.tasks.events("canvas-video-parent").find(e => e.type === "engine_submitted")?.payload.engineTaskId, "engine-video-1");
        assert.equal(dispatcher.cancel("canvas-video-parent").status, "cancelled");
    } finally {
        db.close();
        await fake.close();
    }
});

test("Tela native preview mode from the saved model-specific field reaches the exact POST", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [{ id: "preview", name: "生成中预览", type: "dropdown", input: "preview", default: "off", options: ["off", "on", "auto", "linear", "vae"] }], workflow_revision: null });
    const { db, dispatcher } = makeDispatcher(fake.url);
    try {
        const model = "ch1::Saved Alias";
        for (const mode of [undefined, "off", "auto", "vae:fps=4", "vae:fps=2.5", "on:fps=full", "auto:fps=auto", false, true]) {
            await (dispatcher as unknown as { dispatchVideoViaEngine: (plan: unknown, id: string) => Promise<unknown> })
                .dispatchVideoViaEngine({
                    kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" },
                    input: { model, prompt: "An empty room.", seconds: "7", size: "1280x704",
                        params: { realtimePreviewEnabled: true, selectedVideoModelFieldValues: { [model + "::tela-h3"]: { ...(mode === undefined ? {} : { preview: mode }) } } } },
                }, "canvas-video-parent");
            assert.equal(seen.at(-1)?.preview, mode);
            assert.deepEqual(seen.at(-1)?.fields, {}, "native preview is a top-level API parameter");
        }
        assert.equal(seen.length, 9, "one request for each explicit generation");
    } finally { db.close(); await fake.close(); }
});

test("failed engine submission leaves the exact archived reference on its own generation log", async () => {
    const fake = await startFakeEngine([], { driver: "tela", rejectPng: true, fields: [], workflow_revision: null });
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
    const log = (runtimeTaskId: string) => stores.logs.create({ projectId: "p", nodeId: "n", runtimeTaskId,
        status: "running", platform: "canvas-video", params: { original: true }, references: [],
        inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: [] });
    const current = log("canvas-video-parent"), previous = log("other-attempt");
    const invoke = (generationLogId: string) => (dispatcher as unknown as {
        dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<unknown>;
    }).dispatchVideoViaEngine({ engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" },
        input: { model: "ch1::tela-h3", prompt: "A reference", seconds: "7", size: "1280x704",
            params: { canvasBinding: { segmentId: "s", generationLogId } }, references: [{ url: picture }] },
    }, "canvas-video-parent");
    try {
        await assert.rejects(() => invoke(previous.id), /png chunk too big/);
        assert.deepEqual(stores.logs.get(previous.id)?.params, { original: true });
        assert.deepEqual(stores.logs.get(current.id)?.params, { original: true });
        await assert.rejects(() => invoke(current.id), /png chunk too big/);
        const diagnostic = stores.logs.get(current.id)?.params.engineReferenceDiagnostics as {
            requestId: string; driver: string; references: Array<{ storageKey: string }>;
        };
        assert.equal(diagnostic.driver, "tela");
        assert.equal(diagnostic.requestId, stores.tasks.events("canvas-video-parent").findLast(e => e.type === "engine_video_request")?.payload.requestId);
        assert.deepEqual(await stores.media.read(diagnostic.references[0].storageKey), Buffer.from(picture.split(",")[1], "base64"));
        assert.ok(!JSON.stringify(diagnostic).includes(picture));
    } finally { db.close(); await fake.close(); }
});

async function untilCancel(check:()=>boolean) {
    for(let i=0;i<300;i++) { if(check()) return; await new Promise(r=>setTimeout(r,10)); }
    assert.fail("timed out waiting for cancellation");
}

test("a local stop is immediate; only the original Tela receipt receives a cancellation", async () => {
    const requests: string[] = [];
    let answer!:()=>void;
    const server = http.createServer((req,res)=>{
        requests.push(req.method+" "+req.url);
        answer=()=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({id:"engine-video-1",status:"running",
            remoteCancellation:{provider:"tela",state:"running_not_interruptible",taskId:"native-original"}}));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const { db, stores, dispatcher } = makeDispatcher(base);
    try {
        for (const mode of ["tela-no-receipt", "tela-with-receipt", "unsubmitted"]) {
            stores.tasks.create(mode, "canvas-video", { model: "ch1::tela-h3" }, {});
            stores.tasks.update(mode, { status: "running" });
            if (mode.startsWith("tela")) stores.tasks.addEvent(mode, "tela_submission_started", {});
            if (mode === "tela-with-receipt") stores.tasks.addEvent(mode, "engine_submitted", { engineTaskId: "engine-video-1", baseUrl: base, model: "ch1::tela-h3" });
            assert.equal(dispatcher.cancel(mode).status, "cancelled");
            assert.equal(dispatcher.cancel(mode).status, "cancelled");
            assert.equal(stores.tasks.events(mode).filter(e => e.type === "engine_cancel_confirmed").length, 0);
        }
        await untilCancel(()=>!!answer);
        assert.equal(stores.tasks.get("tela-with-receipt")?.status,"cancelled");
        assert.deepEqual(requests,["POST /v1/tasks/engine-video-1/cancel"]);
        answer();
        await untilCancel(()=>stores.tasks.events("tela-with-receipt").some(e=>e.payload.state==="running_not_interruptible"));
        assert.equal(stores.tasks.get("tela-with-receipt")?.status,"cancelled");
        assert.equal(stores.tasks.get("tela-with-receipt")?.result?.engineSubmissionPending,undefined);
    } finally {
        db.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test("Tela video compatibility failure is reconciled against the original cancelled receipt", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const taskState = { video: "failed", receipt: "cancelled" };
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [] }, undefined, taskState);
    const { db, dispatcher } = makeDispatcher(fake.url);
    const run = () => (dispatcher as unknown as {
        dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<unknown>;
    }).dispatchVideoViaEngine({
        kind: "engine",
        engine: { baseUrl: fake.url, token: "t0ken", model: "tela-h3" },
        input: { model: "ch1::tela-h3", prompt: "Frame.", seconds: "7", size: "1280x704",
            params: { taskMode: "t2va" } },
    }, "canvas-video-parent");
    try {
        await assert.rejects(run, /已取消原视频任务/);
        taskState.receipt = "failed";
        await assert.rejects(run, /generation ended/);
        assert.equal(seen.length, 2, "neither poll result may trigger a retry");
    } finally { db.close(); await fake.close(); }
});

for (const driver of ["tela", "comfyui"]) test(`cancelling during ${driver} POST forwards the late original receipt without importing media`, async () => {
    const requests: string[] = [];
    let finishPost!: () => void;
    let postStarted!: () => void;
    const started = new Promise<void>(resolve => { postStarted = resolve; });
    const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        if (req.url?.startsWith("/v1/models/")) {
            res.end(JSON.stringify({ id: "tela-h3", driver, fields: [], output_nodes: ["9"] }));
        } else if (req.url === "/v1/videos" && req.method === "POST") {
            finishPost = () => res.end(JSON.stringify({ id: "late-tela-id", status: "queued" }));
            postStarted();
        } else if (req.method==="POST" && req.url==="/v1/tasks/late-tela-id/cancel") {
            res.end(JSON.stringify({id:"late-tela-id",status:"cancelled",remoteCancellation:{provider:"tela",state:"confirmed",taskId:"original-native"}}));
        } else res.writeHead(503).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const { db, stores, dispatcher } = makeDispatcher(base);
    const id = "canvas-video-parent";
    try {
        const run = (dispatcher as unknown as {
            dispatchVideoViaEngine: (plan: unknown, taskId: string) => Promise<unknown>;
        }).dispatchVideoViaEngine({
            kind: "engine",
            engine: { baseUrl: base, token: "t0ken", model: "tela-h3" },
            input: { model: "ch1::tela-h3", prompt: "A still room.", seconds: "7", size: "1280x704" },
        }, id);
        const interrupted = assert.rejects(run, /任务已取消/);
        await Promise.race([started, run]);
        assert.equal(dispatcher.cancel(id).status, "cancelled");
        finishPost();
        await interrupted;
        assert.equal(stores.tasks.get(id)?.status, "cancelled");
        assert.equal(stores.tasks.events(id).find(e => e.type === "engine_submitted")?.payload.engineTaskId, "late-tela-id");
        assert.equal(requests.filter(path => path === "POST /v1/videos").length, 1);
        await untilCancel(()=>stores.tasks.events(id).some(e=>e.payload.state==="confirmed"));
        assert.deepEqual(requests.filter(x=>!x.startsWith("GET /v1/models/")),["POST /v1/videos","POST /v1/tasks/late-tela-id/cancel"]);
        assert.equal(stores.tasks.get(id)?.result?.media,undefined);
    } finally {
        db.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

for (const driver of ["tela", "comfyui"]) test(`a restarted ${driver} cancellation resolves only the original request UUID and keeps the late result in history`,async()=>{
    const requestId="d3a99924-f405-43a2-8f3e-971eff04787f", routes:string[]=[];
    const server=http.createServer((req,res)=>{
        routes.push(req.method+" "+req.url);
        const send=(data:object)=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(data));
        if(req.url==="/v1/video-submissions/"+requestId)return send({object:"canvas.video_submission.v1",request_id:requestId,model:"tela-h3",outcome:"accepted",task_id:"original-9"});
        if(req.url==="/v1/tasks/original-9/cancel") return send({id:"original-9",status:"running",remoteCancellation:{provider:"tela",state:"running_not_interruptible",taskId:"native9"}});
        if(req.url==="/v1/tasks/original-9") return send({id:"original-9",status:"succeeded",remoteCancellation:{provider:"tela",state:"already_terminal",taskId:"native9"}});
        res.writeHead(404).end();
    });
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const {db,stores,dispatcher}=makeDispatcher(url);
    const id="cancelled-original";
    try{
        stores.tasks.create(id,"canvas-video",{model:"ch1::tela-h3"},{}); stores.tasks.update(id,{status:"running"});
        if(driver==="tela") stores.tasks.addEvent(id,"tela_submission_started",{});
        stores.tasks.addEvent(id,"engine_video_request",{requestId,baseUrl:url,channelId:"ch1",canvasModel:"ch1::tela-h3",model:"tela-h3"});
        assert.equal(dispatcher.cancel(id).status,"cancelled");
        const afterRestart=new CanvasVideoDispatcher(stores,{} as never,{} as never);
        assert.ok(stores.tasks.listParkedVideoReviewIds("",8).includes(id));
        await afterRestart.restoreParked(stores.tasks.get(id)!,true);
        await afterRestart.restoreParked(stores.tasks.get(id)!,true);
        assert.deepEqual(routes,["GET /v1/video-submissions/"+requestId,"POST /v1/tasks/original-9/cancel","GET /v1/tasks/original-9"]);
        assert.equal(stores.tasks.get(id)?.status,"cancelled");
        assert.equal(stores.tasks.get(id)?.result?.originalEngineStatus,"succeeded");
        assert.equal(stores.tasks.get(id)?.result?.media,undefined);
        assert.ok(!stores.tasks.listParkedVideoReviewIds("",8).includes(id));
    }finally{db.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test("workflow cancellation survives an unavailable gateway, restart, duplicate clicks and a lost response", async () => {
    const id = "workflow-video", other = "unrelated-video", remoteId = "original-workflow";
    const calls: string[] = [];
    let attempts = 0, release!: () => void;
    const server = http.createServer((req,res) => {
        calls.push(req.method+" "+req.url);
        const reply = (status: number, body:object) => res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(body));
        if(req.url==="/v1/tasks/"+remoteId+"/cancel" && req.method==="POST"){
            ++attempts;
            if(attempts===1) {release=()=>reply(503,{}); return;}
            return reply(200,{id:remoteId,status:"cancelled"});
        }
        if(req.url==="/v1/tasks/"+remoteId && req.method==="GET") return reply(200,{id:remoteId,status:attempts>1?"cancelled":"running"});
        reply(404,{});
    });
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const {db,stores,dispatcher}=makeDispatcher(base);
    try {
        for(const taskId of [id,other]){
            stores.tasks.create(taskId,"canvas-video",{model:"ch1::custom/pipe.json"},{});
            stores.tasks.update(taskId,{status:"running"});
            stores.tasks.addEvent(taskId,"engine_submitted",{engineTaskId:taskId===id?remoteId:"keep-running",model:"ch1::custom/pipe.json",baseUrl:base});
        }
        assert.equal(dispatcher.cancel(id).status,"cancelled");
        assert.equal(dispatcher.cancel(id).status,"cancelled");
        await untilCancel(()=>!!release); // local stop returned before the remote response
        release();
        await untilCancel(()=>stores.tasks.events(id).some(e=>e.type==="remote_cancel_observed" && e.payload.state==="unconfirmed"));
        assert.ok(stores.tasks.listParkedVideoReviewIds("",8).includes(id));
        const restarted=new CanvasVideoDispatcher(stores,{} as never,{} as never);
        await restarted.restoreParked(stores.tasks.get(id)!,true);
        await restarted.restoreParked(stores.tasks.get(id)!,true);
        assert.equal(stores.tasks.get(id)?.status,"cancelled");
        assert.equal(stores.tasks.get(id)?.result?.originalEngineStatus,"cancelled");
        assert.equal(stores.tasks.get(other)?.status,"running");
        assert.ok(!stores.tasks.listParkedVideoReviewIds("",8).includes(id));
        assert.deepEqual(calls,["POST /v1/tasks/"+remoteId+"/cancel","GET /v1/tasks/"+remoteId,"POST /v1/tasks/"+remoteId+"/cancel"]);
    } finally { server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r()));db.close(); }
});

test("offline saved tier resolves against the actual aliased model and never falls back at HTTP dispatch", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const descriptor = { fields: [
        { id: "canvas_w", input: "width", type: "number", min: 0, max: 4096, step: 32 },
        { id: "canvas_h", input: "height", type: "number", min: 0, max: 4096, step: 32 },
    ], standard_params: { roles: [{ role: "width", field: "canvas_w", bound: true }, { role: "height", field: "canvas_h", bound: true }] } };
    const fake = await startFakeEngine(seen, descriptor);
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const model = "ch1::video";
        stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: fake.url, apiKey: "t0ken",
            models: [{ name: "video", engineModel: "custom/pipe.json", capability: "video" }] }] });
        const { h3VideoSettings } = await import("./h3-video-request.js");
        const run = (tier: "900p" | "1080p", aspectRatio: string, batch = false) => {
            const saved = { [model]: { [H3_WORKFLOW_RESOLUTION_TIER]: tier },
                [model + "::custom/pipe.json"]: { canvas_w: 864, canvas_h: 480, steps: 19 } };
            const fields = h3VideoSettings({ id: "s", duration: 5 }, {}, {
                selectedVideoModel: model, selectedVideoModelFieldValues: saved, aspectRatio,
                ...(batch ? { resolution: tier } : { dramaResolutionFallback: true, resolution: "480", size: "864x480" }),
            }, "t2v");
            return (dispatcher as any).dispatchVideoViaEngine({
                kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: "custom/pipe.json" },
                input: { model, prompt: "Synthetic", seconds: fields.seconds, params: { ...fields.params, canvasBinding: { segmentId: "s" } } },
            }, "canvas-video-parent");
        };
        for (const [tier, ratio, width, height] of [["900p", "16:9", 1600, 896], ["900p", "9:16", 896, 1600],
            ["1080p", "16:9", 1920, 1088], ["1080p", "9:16", 1088, 1920]] as const) {
            await run(tier, ratio, tier === "1080p");
            const body = seen.at(-1)!;
            assert.equal(body.size, width + "x" + height);
            const fields = body.fields as any;
            assert.deepEqual([fields.canvas_w, fields.canvas_h, fields.steps], [width, height, 19]);
            assert.equal(fields[H3_WORKFLOW_RESOLUTION_TIER], undefined);
        }
        descriptor.fields[1].max = 1024;
        await assert.rejects(run("1080p", "9:16"), /不支持已选分辨率 1080p/);
        assert.equal(seen.length, 4, "incompatible dimensions must fail before POST, without sending 480p");
    } finally { db.close(); await fake.close(); }
});

test("native V17: all advertised tiers and aspect ratios reach HTTP size without overriding the author's hidden MP; archives retain estimates separately", async () => {
    const { nativeV17ModelDetail } = await import("./engine-video-resolution.fixture.js");
    const descriptor = nativeV17ModelDetail();
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, descriptor);
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const model = "ch1::alias", workflow = descriptor.id;
        stores.settings.set("ai.config", { channels: [{ id: "ch1", kind: "api", baseUrl: fake.url, apiKey: "t0ken",
            models: [{ name: "alias", engineModel: workflow, capability: "video" }] }] });
        const { h3VideoSettings } = await import("./h3-video-request.js");
        const run = async (tier: "480p" | "720p" | "900p" | "1080p", aspectRatio: string, size?: string) => {
            const fields = h3VideoSettings({ id: "s", duration: 5 }, {}, {
                selectedVideoModel: model, aspectRatio, ...(size ? { size, resolution: size.split("x").map(Number).reduce((a,b)=>Math.min(a,b)).toString(), dramaResolutionFallback: true } : {}),
                selectedVideoModelFieldValues: {
                    ...(!size ? { [model]: { [H3_WORKFLOW_RESOLUTION_TIER]: tier } } : {}),
                    [model + "::" + workflow]: { megapixels: 0.4, aspect_ratio: "21:9 (Ultrawide)", steps: 19 },
                },
            }, "t2v");
            const log = stores.logs.create({projectId: "p", nodeId: "n", segmentId: "s", status: "running", platform: "selected-video-model",
                runtimeTaskId: "canvas-video-parent", params: {}, references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: []});
            await (dispatcher as any).dispatchVideoViaEngine({
                kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: workflow },
                input: { model, prompt: "Synthetic", seconds: fields.seconds, size: fields.params.size,
                    params: { ...fields.params, canvasBinding: { segmentId: "s", generationLogId: log.id } } },
            }, "canvas-video-parent");
            return stores.logs.get(log.id);
        };
        for (const expected of descriptor.video_size.tiers) {
            const history = await run(expected.tier, expected.aspect_ratio);
            const body = seen.at(-1)!;
            assert.equal(body.size, expected.width + "x" + expected.height);
            const fields = body.fields as Record<string, unknown>;
            assert.equal(fields.megapixels, undefined);
            assert.equal(fields.aspect_ratio, undefined);
            assert.equal(fields.width, undefined);
            assert.equal(fields.height, undefined);
            assert.equal(fields.steps, 19);
            assert.equal(fields[H3_WORKFLOW_RESOLUTION_TIER], undefined);
            assert.deepEqual(history?.params.requestedVideoSize, { width: expected.width, height: expected.height });
            assert.deepEqual(history?.params.firstPassVideoSizeEstimate, { width: expected.estimated_width, height: expected.estimated_height });
        }
        // The existing whole-episode scheduler can still send a frozen pixel
        // request instead of a saved tier. It must use the same native mapping.
        const legacy = await run("900p", "16:9", "1600x896");
        assert.equal(seen.at(-1)?.size, "1600x896");
        assert.equal((seen.at(-1)?.fields as Record<string, unknown>).megapixels, undefined);
        assert.deepEqual(legacy?.params.firstPassVideoSizeEstimate, { width: 1664, height: 928 });
        const count = seen.length;
        descriptor.video_size.tiers = descriptor.video_size.tiers.filter(item => item.tier !== "1080p");
        await assert.rejects(run("1080p", "9:16"), /不支持已选分辨率 1080p/);
        await assert.rejects(run("1080p", "9:16", "1088x1920"), /不支持已选分辨率 1080p/);
        assert.equal(seen.length, count);
        // A claimed generic supported role cannot stand in for missing proof.
        delete (descriptor as any).video_size;
        await assert.rejects(run("900p", "16:9"), /不支持已选分辨率 900p/);
        assert.equal(seen.length, count);
        // Ordinary/direct configured MP is not rewritten merely because this
        // model supports derived sizes.
        const ordinary = await (dispatcher as any).dispatchVideoViaEngine({ kind: "engine", engine: { baseUrl: fake.url, token: "t0ken", model: workflow },
            input: { model, prompt: "ordinary", params: { megapixels: 1.2 } } }, "canvas-video-parent");
        assert.ok(ordinary);
        assert.equal((seen.at(-1)?.fields as Record<string, unknown>).megapixels, 1.2);
    } finally { db.close(); await fake.close(); }
});

test("gateway continuation sends the selected archive bytes and matching engine task, never canvas-local identity", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen);
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const model="ch1::custom/pipe.json";
        const archive=stores.media.store(MP4,{mimeType:"video/mp4",category:"output",name:"prev.mp4"});
        stores.tasks.create("canvas-old","canvas-video",{model},{});
        stores.tasks.update("canvas-old",{status:"succeeded",result:{media:[{storageKey:archive.storageKey}]}});
        stores.tasks.addEvent("canvas-old","engine_submitted",{engineTaskId:"engine-old",baseUrl:fake.url,model});
        const dispatch=(sourceKey:string)=> (dispatcher as any).dispatchVideoViaEngine({
            kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model:"custom/pipe.json"},
            input:{model,prompt:"next",continuation:{saveLatent:true,source:{storageKey:sourceKey,url:"/media/incorrect",taskId:"canvas-old"}},
                params:{resume_prev:true,prev_video:"/media/wrong",latent_prev_task:"canvas-old"}},
        },"canvas-video-parent");
        await dispatch(archive.storageKey);
        assert.deepEqual(seen.at(-1)?.continuation,{mode:"video",save_latent:true,source_task_id:"engine-old",source_video:"data:video/mp4;base64,"+MP4.toString("base64")},"isolated submission uses auto format and passes the video");
        assert.equal((seen.at(-1)?.fields as Record<string,unknown>).latent_prev_task,undefined);
        const alternate=stores.media.store(Buffer.concat([MP4,Buffer.from("changed")]),{mimeType:"video/mp4",category:"output",name:"alt.mp4"});
        await dispatch(alternate.storageKey);
        assert.equal((seen.at(-1)?.continuation as Record<string,unknown>).source_task_id,undefined);
    } finally {db.close();await fake.close();}
});

test("consecutive canvas submission auto-selects latent format without uploading the predecessor video", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, {}, undefined, undefined, "latent");
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    try {
        const archive=stores.media.store(MP4,{mimeType:"video/mp4",category:"output",name:"prev.mp4"});
        stores.tasks.create("canvas-old","canvas-video",{model:"custom/pipe.json"},{});
        stores.tasks.update("canvas-old",{status:"succeeded",result:{media:[{storageKey:archive.storageKey}]}});
        stores.tasks.addEvent("canvas-old","engine_submitted",{engineTaskId:"engine-old",baseUrl:fake.url,model:"custom/pipe.json"});
        await (dispatcher as any).dispatchVideoViaEngine({
            kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model:"custom/pipe.json"},
            input:{model:"custom/pipe.json",prompt:"next",continuation:{saveLatent:true,source:{storageKey:archive.storageKey,url:"/media/incorrect",taskId:"canvas-old"}}},
        },"canvas-video-parent");
        assert.deepEqual(seen.at(-1)?.continuation,{mode:"latent",save_latent:true,source_task_id:"engine-old",source_sha256:archive.sha256},
            "consecutive submission selects latent and skips source_video upload");
    } finally {db.close();await fake.close();}
});

test("dynamic video sends real ordered references once even when catalog's first workflow has fewer slots", async () => {
    const seen:Array<Record<string,unknown>>=[];
    const fake=await startFakeEngine(seen,{routing_mode:"llm",workflow_capability_provisional:true});
    const {db,stores,dispatcher}=makeDispatcher(fake.url);
    try {
        const image=stores.media.store(Buffer.from("synthetic image"),{mimeType:"image/png",category:"output",name:"ref.png"});
        await (dispatcher as any).dispatchVideoViaEngine({kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model:"omni"},
            input:{model:"ch1::omni",prompt:"semantic",references:Array.from({length:5},()=>({storageKey:image.storageKey})),params:{}}},"canvas-video-parent");
        assert.equal(seen.length,1);assert.equal((seen[0].images as string[]).length,5);
        assert.equal((seen[0].fields as Record<string,unknown>).image1,undefined);
        assert.equal(seen[0].model,"omni");
    } finally {db.close();await fake.close();}
});

test("formal dynamic H3 sends only the frozen media, not legacy model field snapshots", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, {routing_mode:"llm",workflow_capability_provisional:true});
    const {db,stores,dispatcher}=makeDispatcher(fake.url);
    try {
        const refs = [1,2,3].map(n => stores.media.store(Buffer.from("ref"+n), {mimeType:"image/png",category:"output",name:n+".png"}));
        const wire = refs.map((_, i) => "data:image/png;base64,"+Buffer.from("ref"+(i+1)).toString("base64"));
        await (dispatcher as any).dispatchVideoViaEngine({kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model:"omni"},
            input:{model:"ch1::omni",prompt:"semantic",sourceClipTiming:true,seconds:"12",references:refs.map(r=>({storageKey:r.storageKey})),
                params:{canvasBinding:{segmentId:"clip"},selectedVideoModelFieldValues:{"ch1::omni":{reference_image_1:wire[0],reference_image_2:wire[1],reference_image_3:wire[2],image1:wire[0],seed:7}}}}},"canvas-video-parent");
        assert.deepEqual(seen[0].images,wire);
        assert.equal((seen[0].fields as any).reference_image_1,undefined);
        assert.equal((seen[0].fields as any).reference_image_2,undefined);
        assert.equal((seen[0].fields as any).reference_image_3,undefined);
        assert.equal((seen[0].fields as any).image1,undefined);
        assert.equal((seen[0].fields as any).seed,7);
    } finally {db.close();await fake.close();}
});

test("H3 materializes external references once; binding map and provider bytes remain identical", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = await startFakeEngine(seen, { driver: "tela", fields: [], workflow_revision: null });
    const { db, stores, dispatcher } = makeDispatcher(fake.url);
    let reads = 0;
    const original = Buffer.from("first remote image");
    const changed = Buffer.from("second remote image");
    const source = http.createServer((_req,res) => {
        res.writeHead(200, {"content-type":"image/png"}).end(++reads === 1 ? original : changed);
    });
    await new Promise<void>(resolve => source.listen(0, "127.0.0.1", resolve));
    try {
        const url = `http://127.0.0.1:${(source.address() as {port:number}).port}/subject.png`;
        const media = new H3ChildMedia(stores);
        const prepared = await media.prepare({}, {}, "ref2va", null, [
            {id:"anchor", name:"first.png", type:"image", usage:"first_frame", url},
            {id:"subject", name:"second.png", type:"image", usage:"reference", url},
        ], [], []);
        assert.equal(reads, 1, "two bindings to one external source must share the same physical intake");
        assert.deepEqual(prepared.actualReferences.map(r => r.id), ["anchor","subject"]);
        assert.equal(prepared.actualReferences[0].storageKey, prepared.actualReferences[1].storageKey);
        assert.equal(prepared.actualReferences[0].sha256, createHash("sha256").update(original).digest("hex"));
        const wire = videoModelReferences(prepared.actualReferences);
        assert.deepEqual(wire.references.map(ref=>ref.usage),["first_frame",undefined]);
        const run = () => (dispatcher as unknown as {dispatchVideoViaEngine:(plan:unknown,id:string)=>Promise<unknown>}).dispatchVideoViaEngine({
            engine: {baseUrl:fake.url, token:"t0ken", model:"tela-h3"},
            input: {model:"ch1::tela-h3", prompt:"Anchor <Picture 1>, subject <Picture 2>.", seconds:"7", size:"1280x704",
                params:{taskMode:"ref2va"}, ...wire},
        }, "canvas-video-parent");
        await run();
        assert.equal(reads, 1, "provider POST must not re-fetch external reference");
        const expected = `data:image/png;base64,${original.toString("base64")}`;
        assert.deepEqual(seen[0].images, [expected]);
        assert.equal(seen[0].first_frame, expected);
        const proof = stores.tasks.events("canvas-video-parent").find(e => e.type === "engine_reference_fingerprints")!.payload.references as Array<Record<string, unknown>>;
        assert.deepEqual(proof.map(ref=>[ref.slot,ref.referenceId,ref.sha256,ref.expectedSha256]), [
            ["images[0]","subject",prepared.actualReferences[1].sha256,prepared.actualReferences[1].sha256],
            ["first_frame","anchor",prepared.actualReferences[0].sha256,prepared.actualReferences[0].sha256],
        ]);
        const archive = stores.media.meta(String(prepared.actualReferences[0].storageKey))!;
        fs.writeFileSync(archive.filePath, changed);
        await assert.rejects(run(), /实际提交前已变化/);
        assert.equal(seen.length, 1);
        db.db.prepare("DELETE FROM media_files WHERE storage_key=?").run(archive.storageKey);
        await assert.rejects(run(), /正式参考必须从对应 Backend 归档读取/);
        assert.equal(seen.length, 1);
        assert.equal(reads, 1);
    } finally { db.close(); await fake.close(); await new Promise<void>(resolve=>source.close(()=>resolve())); }
});

test("formal duration over 15 seconds is rejected before a task or engine request", async()=>{
    const seen:Array<Record<string,unknown>>=[];
    const fake=await startFakeEngine(seen),{db,stores,dispatcher}=makeDispatcher(fake.url);
    try {
        for(const seconds of ["23","15.001","0","NaN"]) {
            assert.throws(()=>dispatcher.start({projectId:"p",nodeId:"n",model:"ch1::custom/pipe.json",prompt:"test",seconds,sourceClipTiming:true,clientTaskId:"invalid-"+seconds}),/CLIP_DURATION_UNSUPPORTED/);
            assert.equal(stores.tasks.get("invalid-"+seconds),null);
        }
        assert.equal(seen.length,0);
    } finally {db.close();await fake.close();}
});

test("explicit batch can consume the verified predecessor latent on its last segment even after quiet window", async () => {
    const seen:Array<Record<string,unknown>>=[];
    const fake=await startFakeEngine(seen,{exported:true},undefined,undefined,"video");
    const {db,stores,dispatcher}=makeDispatcher(fake.url);
    try {
        const archive=stores.media.store(MP4,{mimeType:"video/mp4",category:"output",name:"prev.mp4"});
        const model="custom/pipe.json";
        stores.tasks.create("canvas-old","canvas-video",{model},{});
        stores.tasks.update("canvas-old",{status:"succeeded",result:{media:[{storageKey:archive.storageKey}]}});
        stores.tasks.addEvent("canvas-old","engine_submitted",{engineTaskId:"engine-old",baseUrl:fake.url,model});
        await (dispatcher as any).dispatchVideoViaEngine({kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model},
            input:{model,prompt:"last",canvasBatch:{id:"batch",key:"last"},continuation:{saveLatent:false,source:{storageKey:archive.storageKey,url:stores.media.url(archive),taskId:"canvas-old"}}}},"canvas-video-parent");
        assert.deepEqual(seen.at(-1)?.continuation,{mode:"latent",save_latent:false,source_task_id:"engine-old",source_sha256:archive.sha256});
        // Journal registration is unavailable (no canvasBatch binding on this request).
        // The reviewed parent still has two exact target Clips.
        stores.tasks.create("h3-parent","canvas-h3-run",{projectId:"p",runPlan:{plans:[{nodeId:"n",segmentId:"head"},{nodeId:"n",segmentId:"last"}]}},{});
        await (dispatcher as any).dispatchVideoViaEngine({kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model},
            input:{model,prompt:"last",params:{parentTaskId:"h3-parent",canvasBinding:{projectId:"p",nodeId:"n",segmentId:"last"}},
                continuation:{saveLatent:false,source:{storageKey:archive.storageKey,url:stores.media.url(archive),taskId:"canvas-old"}}}},"canvas-video-parent");
        assert.deepEqual(seen.at(-1)?.continuation,{mode:"latent",save_latent:false,source_task_id:"engine-old",source_sha256:archive.sha256});
        // A parent belonging to another project is not proof of a reviewed batch.
        await (dispatcher as any).dispatchVideoViaEngine({kind:"engine",engine:{baseUrl:fake.url,token:"t0ken",model},
            input:{model,prompt:"last",params:{parentTaskId:"h3-parent",canvasBinding:{projectId:"other",nodeId:"n",segmentId:"last"}},
                continuation:{saveLatent:false,source:{storageKey:archive.storageKey,url:stores.media.url(archive),taskId:"canvas-old"}}}},"canvas-video-parent");
        assert.equal((seen.at(-1)?.continuation as {mode:string}).mode,"video");
    }finally{db.close();await fake.close();}
});

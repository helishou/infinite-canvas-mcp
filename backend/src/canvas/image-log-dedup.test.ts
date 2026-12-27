import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import sharp from "sharp";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { CanvasImageDispatcher } from "./image-dispatcher.js";

async function settle(db: BackendDatabase, id: string) {
    for (let i = 0; i < 300 && ["queued", "running"].includes(db.getTask(id)!.status); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(!["queued", "running"].includes(db.getTask(id)!.status), "任务未进入终态");
}

test("画布生图通过引擎只提交一次，只写一条 canvas-image 日志，归档结果和实际 seed", async (t: TestContext) => {
    const model = "custom/Flux2-Klein.json";
    const outputImage = await sharp({ create: { width: 64, height: 64, channels: 3, background: "blue" } }).png().toBuffer();
    const submissions: Array<{ model: string; prompt: string; fields: Record<string, unknown>; images: string[]; size: string }> = [];
    const paths: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === "/v1/models/custom%2FFlux2-Klein.json") return Response.json({
            id: model,
            fields: [
                { id: "f_prompt", name: "提示词", type: "text", node: "10", input: "text", isPrompt: true },
                { id: "image1", name: "参考图", type: "image", node: "10", input: "image" },
            ],
            image_input: { counts: [1], field_ids: ["image1"] },
        });
        if (path === "/v1/images/generations") {
            const body = JSON.parse(String(init?.body));
            if (body.dry_run === true) return Response.json({ model: body.images?.length === 1 ? model : "wrong-route" });
            submissions.push(body);
            return Response.json({ task_id: "engine-1", seed: 0, data: [{ url: "https://fixture.invalid/media/result.png" }] });
        }
        if (path === "/media/result.png") return new Response(outputImage, { headers: { "content-type": "image/png" } });
        throw new Error(`unexpected fetch: ${path}`);
    });

    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [{ id: "source", type: "config", metadata: {} }], connections: [] });
    const stores = createStores(db);
    stores.settings.set("ai.config", {
        channels: [{ id: "ch1", kind: "comfyui", models: [{ name: model, capability: "image", workflows: [model] }] }],
    });
    const dispatcher = new CanvasImageDispatcher({ url: "http://unused.local" } as never, stores, {} as never, {} as never);
    const input = {
        projectId: "p", nodeId: "source", model: `ch1::${model}`, prompt: "现在生成第1张卖点图片 图片1",
        clientTaskId: "t1", count: 1, width: 1024, height: 1024,
        loopInputImages: [{ id: "shot1", name: "镜 1.png", mimeType: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" }],
    };
    const result = dispatcher.start(input);
    assert.equal(result.executor, "engine-image");
    assert.equal(dispatcher.start(input).taskId, result.taskId);
    await settle(db, result.taskId);
    assert.equal(dispatcher.start(input).taskId, result.taskId);
    const task = db.getTask(result.taskId)!;
    assert.equal(task.status, "succeeded", String(task.error));
    assert.deepEqual(paths, ["/v1/models/custom%2FFlux2-Klein.json", "/v1/images/generations", "/v1/models/custom%2FFlux2-Klein.json", "/v1/images/generations", "/media/result.png"]);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].model, model);
    assert.equal(submissions[0].fields.f_prompt, input.prompt);
    assert.equal(submissions[0].size, "1024x1024");
    assert.deepEqual(submissions[0].images, [input.loopInputImages[0].dataUrl]);
    assert.equal(JSON.stringify(task.input).includes("base64"), false);

    const logs = stores.logs.list({ projectId: "p" });
    assert.deepEqual(logs.map((log) => [log.platform, log.status]), [["canvas-image", "success"]]);
    assert.equal(logs[0].runtimeTaskId, result.taskId);
    assert.deepEqual(logs[0].params.actualSubmission, { seed: 0 });
    assert.deepEqual(task.result?.actualSubmission, { seed: 0 });
    const [file] = task.result!.media as Array<{ storageKey: string }>;
    assert.deepEqual(await stores.media.read(file.storageKey), outputImage);
});

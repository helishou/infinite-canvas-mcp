// RunningHub profiles are resolved by the independent media engine. Exercise
// profile selection separately from the actual canvas entry points, mocking
// only the engine transport (never a live provider).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { CanvasEngineClient } from "./engine-client.js";

import { CanvasImageDispatcher, executionImageInputs } from "./image-dispatcher.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";
import {
  resolveWorkflowBindingForModel,
  usesRunningHubBinding,
} from "./model-workflow.js";

const PROFILE_ID = "2efeb650-2c9f-494b-80af-1e5c661c4730";
const CHANNEL_ID = "local-comfyui";

function aiConfig(models: unknown[]) {
  return {
    channels: [
      {
        id: CHANNEL_ID,
        name: "本地 ComfyUI",
        kind: "comfyui",
        models,
      },
    ],
  };
}

const cloudModel = {
  name: "云端生视频",
  capability: "video",
  workflowBindings: {
    text: { provider: "runninghub", profileId: PROFILE_ID },
  },
};

const localModel = {
  name: "本地生视频",
  capability: "video",
  workflows: ["custom/h3-local-t2va.json"],
  workflowRouting: { text: "custom/h3-local-t2va.json" },
};

const cloudImage = { ...cloudModel, name: "云端生图", capability: "image" };

test("图片按参考数分场景，视频的图片/视频混合输入统一走所选工作流", () => {
  const config = aiConfig([cloudImage, cloudModel, localModel]);
  assert.equal(usesRunningHubBinding(config, cloudImage.name, 0), true);
  assert.equal(usesRunningHubBinding(config, cloudImage.name, 1), false);
  for (const count of [0, 1, 3]) {
    const resolved = resolveWorkflowBindingForModel(config, cloudModel.name, count);
    assert.deepEqual(resolved.ok && resolved.binding, { provider: "runninghub", profileId: PROFILE_ID });
    assert.equal(usesRunningHubBinding(config, localModel.name, count), false);
  }
});

test("executionImageInputs：循环图在前、固定参考图在后", () => {
  const loop = { storageKey: "loop" };
  const fixed = [{ storageKey: "a" }, { storageKey: "b" }];
  assert.deepEqual(executionImageInputs({ loopInputImages: [loop], references: fixed }), [
    loop,
    ...fixed,
  ]);
  assert.deepEqual(executionImageInputs({}), []);
});

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

function fixture(t: TestContext, unavailable = false) {
  const db = new BackendDatabase(":memory:");
  t.after(() => db.close());
  const stores = createStores(db);
  stores.settings.set("ai.config", aiConfig([cloudImage, cloudModel]));
  const calls: Record<string, unknown>[] = [];
  const client = CanvasEngineClient.prototype;
  t.mock.method(client, "modelInfoForRequest", async (model: string) => {
    assert.equal(model, cloudImage.name);
    if (unavailable) throw new Error("RunningHub 档案不可用");
    return { fields: [], imageInput: { fieldIds: [], counts: [0] } };
  });
  t.mock.method(client, "generateImages", async (request: Record<string, unknown>) => {
    calls.push(request);
    return { taskId: "img", media: [{ url: "image.png", mime_type: "image/png" }] };
  });
  t.mock.method(client, "modelInfo", async (model: string) => {
    assert.equal(model, cloudModel.name);
    return { fields: [], mediaInputs: { images: [], videos: [], audios: [] } };
  });
  t.mock.method(client, "createVideo", async (request: Record<string, unknown>) => {
    calls.push(request);
    return { taskId: "remote-video" };
  });
  t.mock.method(client, "waitVideo", async (id: string) => {
    assert.equal(id, "remote-video");
    return { status: "succeeded", media: [{ url: "clip.mp4", mime_type: "video/mp4" }] };
  });
  t.mock.method(client, "fetchMedia", async (url: string) => {
    assert.ok(["clip.mp4", "image.png"].includes(url));
    return new Response(url === "clip.mp4" ? mp4 : png);
  });
  const image = new CanvasImageDispatcher({} as never, stores, {} as never, {} as never);
  const video = new CanvasVideoDispatcher(stores, {} as never, {} as never);
  const settle = async (id: string) => {
    for (let i = 0; i < 200 && ["queued", "running"].includes(stores.tasks.get(id)!.status); i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const task = stores.tasks.get(id)!;
    assert.ok(["failed", "succeeded"].includes(task.status), task.status);
    return task;
  };
  return { image, video, settle, stores, calls };
}

test("图片任务：按绑定模型提交一次，传递提示词和种子，归档引擎回传的图片", async t => {
  const { image, calls, settle, stores } = fixture(t);
  const result = image.start({ model: cloudImage.name, prompt: "日出", count: 1, params: { seed: 42 }, clientTaskId: "canvas-1" });
  assert.equal(result.executor, "engine-image");
  const task = await settle(result.taskId);
  assert.equal(task.status, "succeeded", task.error || "");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, cloudImage.name);
  assert.equal(calls[0].prompt, "日出");
  assert.deepEqual(calls[0].fields, { seed: 42 });
  const media = (task.result!.media as Array<{ storageKey: string }>)[0];
  assert.deepEqual(await stores.media.read(media.storageKey), png);
});

test("图片任务：没有对应输入槽的场景不提交生成", async t => {
  const { image, calls, settle, stores } = fixture(t);
  const seed = stores.media.store(png, { name: "seed.png", mimeType: "image/png" });
  const result = image.start({ model: cloudImage.name, prompt: "日出", references: [{ storageKey: seed.storageKey, mimeType: "image/png" }], clientTaskId: "canvas-3" });
  const task = await settle(result.taskId);
  assert.equal(task.status, "failed");
  assert.match(String(task.error), /图片输入槽/);
  assert.equal(calls.length, 0);
});

test("图片任务：引擎无法解析 RunningHub 档案时明确报错，不回落本地", async t => {
  const { image, calls, settle } = fixture(t, true);
  const result = image.start({ model: cloudImage.name, prompt: "日出", clientTaskId: "canvas-2" });
  const task = await settle(result.taskId);
  assert.equal(task.status, "failed");
  assert.match(String(task.error), /RunningHub 档案不可用/);
  assert.equal(calls.length, 0);
});

test("视频任务：绑定模型走视频引擎，回执关联父任务，产物按视频归档", async t => {
  const { video, calls, stores, settle } = fixture(t);
  const result = video.start({ model: cloudModel.name, prompt: "镜头推进", seconds: "6", clientTaskId: "canvas-video-1" });
  assert.equal(result.executor, "engine");
  const task = await settle(result.taskId);
  assert.equal(task.status, "succeeded", task.error || "");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, cloudModel.name);
  assert.equal(calls[0].prompt, "镜头推进");
  assert.equal(calls[0].seconds, "6");
  const receipts = stores.tasks.events(task.id).filter(e => e.type === "engine_submitted");
  assert.deepEqual(receipts.map(e => e.payload.engineTaskId), ["remote-video"]);
  const media = (task.result!.media as Array<{ storageKey: string }>)[0];
  assert.deepEqual(await stores.media.read(media.storageKey), mp4);
});

test("视频任务：重复 clientTaskId 复用既有任务，不重复提交云端", async t => {
  const { video, calls, settle } = fixture(t);
  const input = { model: cloudModel.name, prompt: "a", clientTaskId: "canvas-video-2" };
  const result = video.start(input);
  assert.equal(video.start(input).taskId, result.taskId);
  assert.equal((await settle(result.taskId)).status, "succeeded");
  assert.equal(video.start(input).taskId, result.taskId);
  assert.equal(calls.length, 1);
});

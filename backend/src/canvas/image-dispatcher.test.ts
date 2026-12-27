import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import crypto from "node:crypto";
import { imageWorkflowFieldValues } from "./image-engine-fields.js";
import { CanvasImagePlanner } from "./image-execution-plan.js";
import { ImageInputMedia } from "./image-input-media.js";
import { ImageProviders } from "./image-providers.js";

import { CanvasImageDispatcher, type CanvasImageReference } from "./image-dispatcher.js";

test("workflow invocation count is not an upper limit on output images", async () => {
    const dispatcher = dispatcherWith();
    (dispatcher as any).dispatchWorkflow = async () => ({ media: [{ url: "237.png" }, { url: "812.png" }] });
    const result = await (dispatcher as any).dispatch({ executor: "comfy-workflow", workflow: "MJ", input: { count: 1, imageIds: ["slot"] } }, "task");
    assert.equal(result.media.length, 2);
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.media.map((item: any) => item.imageId), ["slot", "slot"]);
});

test("中转站 gpt-image 模型落到 direct-image，不被误判成引擎（回归：带参考图报 0 图片输入槽）", () => {
    const thirdPartyConfig = {
        channels: [{
            id: "gUIhQvjmKncb3eo3am204", name: "中转站", kind: "api", apiFormat: "openai",
            baseUrl: "https://api.kunrouai.com", apiKey: "sk-x",
            models: [{ name: "gpt-image-2.6-1k", capability: "image" }],
        }],
    };
    const planner = new CanvasImagePlanner(
        { settings: { get: () => thirdPartyConfig } } as never,
        { supports: (m: string) => /(^|::)gpt-image/i.test(m) } as never,
        {} as never,
    );
    const plan = planner.plan({
        model: "gUIhQvjmKncb3eo3am204::gpt-image-2.6-1k",
        prompt: "一只猫",
        references: [{ storageKey: "image:ref" }],
        loopInputImages: [],
    });
    assert.equal(plan.executor, "direct-image");
    assert.equal("engine" in plan, false);
});

function task(id: string, input: Record<string, unknown>, status: "queued" | "running" | "succeeded" = "queued") {
    return { id, kind: "canvas-image", status, progress: status === "succeeded" ? 1 : 0, input, params: {}, result: status === "succeeded" ? { media: [] } : null, error: null, createdAt: "", updatedAt: "", executor: "direct-image", outputs: [] };
}

function dispatcherWith(overrides: { tasks?: Record<string, unknown>; media?: Record<string, unknown>; directImage?: Record<string, unknown>; projects?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) {
    return new CanvasImageDispatcher(
        { url: "http://127.0.0.1:17370" } as never,
        {
            tasks: (overrides.tasks || {}) as never,
            media: (overrides.media || {}) as never,
            settings: (overrides.settings || { get: () => undefined }) as never,
            logs: { create: () => { throw new Error("日志不应在此测试中创建"); } } as never,
            projects: (overrides.projects || { get: () => null }) as never,
        } as never,
        (overrides.directImage || { supports: () => true }) as never,
        {} as never,
        {} as never,
    );
}

test("正式参考数量和顺序不一致时不创建任务；上传前字节变化不调用 provider", async () => {
    const original = Buffer.from("approved"), sha256 = crypto.createHash("sha256").update(original).digest("hex");
    const snapshot = { schemaVersion: 1, targetId: "FRAME", sourceNodeId: "source", sourceHash: "a".repeat(64), promptHash: "b".repeat(64), inputHash: "c".repeat(64),
        references: [{ label: "<Picture 1>", nodeId: "role", assetId: "ROLE", assetVersion: "v1", storageKey: "image:approved", sha256, role: "identity" }] };
    let created = 0, providerCalls = 0;
    const parent = task("parent", {}, "queued");
    const dispatcher = dispatcherWith({ tasks: { get: (id: string) => id === "parent" && created ? parent : null, list: () => [],
        create: (_id: string, _kind: string, input: Record<string, unknown>) => { created++; parent.input = input; return parent; },
        update: (_id: string, patch: Record<string, unknown>) => Object.assign(parent, patch), addEvent: () => ({}) },
        media: { meta: () => ({ storageKey: "image:approved", mimeType: "image/png" }), read: () => Buffer.from("changed before upload") },
        directImage: { supports: () => true, run: () => { providerCalls++; throw new Error("must never submit changed bytes"); } } });
    const input = { model: "gpt-image-2", prompt: "Formal prompt", clientTaskId: "parent", params: { productionImageInput: snapshot } };
    assert.throws(() => dispatcher.start({ ...input, references: [] }), /数量/);
    assert.throws(() => dispatcher.start({ ...input, references: [{ storageKey: "image:other" }] }), /正式顺序/);
    assert.equal(created, 0);
    dispatcher.start({ ...input, references: [{ storageKey: "image:approved" }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(parent.status, "failed"); assert.match(String((parent as any).error), /字节在提交前变化/);
    assert.equal(providerCalls, 0);
    assert.equal((parent.input.references as any[])[0].sha256, sha256);
});

test("图片任务只保存参考图媒体句柄，不把 dataUrl 写入任务输入", async () => {
    const records = new Map<string, ReturnType<typeof task>>();
    const media = new Map<string, { storageKey: string; mimeType: string; filePath: string; bytes: number; width: null; height: null; durationMs: null; createdAt: string }>();
    const storedData: Buffer[] = [];
    const outer = task("outer", {}, "queued");
    records.set(outer.id, outer);
    const child = task("child", {}, "succeeded");
    records.set(child.id, child);
    const tasks = {
        get: (id: string) => records.get(id) || null,
        list: () => [],
        create: (id: string, _kind: string, input: Record<string, unknown>, params: Record<string, unknown>) => {
            outer.input = input;
            outer.params = params;
            records.set(id, outer);
            return outer;
        },
        update: (id: string, patch: Record<string, unknown>) => Object.assign(records.get(id)!, patch),
        addEvent: () => ({}),
    };
    const mediaStore = {
        meta: (key: string) => media.get(key) || null,
        store: (data: Buffer, options: Record<string, unknown>) => {
            storedData.push(data);
            const value = { storageKey: "image:reference-1", mimeType: String(options.mimeType || "image/png"), filePath: "", bytes: data.length, width: null, height: null, durationMs: null, createdAt: "" };
            media.set(value.storageKey, value);
            return value;
        },
        url: () => "/media/image%3Areference-1",
    };
    const directImage = {
        supports: () => true,
        run: (request: { references?: Array<{ data: Buffer }> }, _hooks: unknown, childTaskId: string) => {
            assert.equal(request.references?.length, 1);
            assert.deepEqual(request.references?.[0].data, Buffer.from("hello"));
            return records.get(childTaskId) || child;
        },
    };

    const dispatcher = dispatcherWith({ tasks, media: mediaStore, directImage });
    dispatcher.start({ model: "gpt-image-2", prompt: "test", references: [{ id: "ref-1", name: "ref.png", dataUrl: "data:image/png;base64,aGVsbG8=" }] as CanvasImageReference[] });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(storedData.length, 1);
    assert.equal((outer.input.references as Array<Record<string, unknown>>)[0].dataUrl, undefined);
    assert.equal((outer.input.references as Array<Record<string, unknown>>)[0].storageKey, "image:reference-1");
});

test("同一源节点相同请求按 sourceNodeId 去重，不受新结果节点影响", () => {
    const active = task("active-task", { projectId: "project-1", nodeId: "old-result", sourceNodeId: "source-config", model: "gpt-image-2", prompt: "test" }, "running");
    let directCalls = 0;
    const dispatcher = dispatcherWith({
        tasks: {
            get: (id: string) => id === active.id ? active : null,
            list: () => [active],
            create: () => { throw new Error("不应创建第二个任务"); },
        },
        media: { meta: () => null },
        directImage: { supports: () => true, run: () => { directCalls++; throw new Error("不应启动第二次模型调用"); } },
    });

    const result = dispatcher.start({ projectId: "project-1", nodeId: "new-result", sourceNodeId: "source-config", model: "gpt-image-2", prompt: "test" });

    assert.equal(result.taskId, active.id);
    assert.equal(directCalls, 0);
});

test("同一源节点的不同提示词不能复用运行中任务", () => {
    const active = task("active-task", { projectId: "project-1", nodeId: "old-result", sourceNodeId: "source-config", model: "gpt-image-2", prompt: "cat" }, "running");
    let created = 0;
    const dispatcher = dispatcherWith({
        tasks: {
            get: (id: string) => id === active.id ? active : null,
            list: () => [active],
            create: () => { created++; return task(`new-${created}`, {}, "queued"); },
            update: () => active,
            addEvent: () => ({}),
        },
        media: { meta: () => null },
        directImage: { supports: () => true, run: () => { throw new Error("测试只验证任务去重边界"); } },
        projects: { get: () => null },
    });
    const result = dispatcher.start({ sourceNodeId: "source-config", model: "gpt-image-2", prompt: "dog" });
    assert.notEqual(result.taskId, active.id);
    assert.equal(created, 1);
});

test("canvas engine fields map 16:9 and auto-correct a mismatched saved 1:1 choice", () => {
    const aspect = { id: "f_1790686390394_nzk9", node: "11", input: "aspect_ratio", name: "Aspect ratio", type: "dropdown", default: "9:16 (Portrait Widescreen)", options: ["1:1 (Square)", "9:16 (Portrait Widescreen)", "16:9 (Widescreen)"] };
    const prompt = { id: "prompt", node: "11", input: "prompt", name: "Prompt", type: "text", isPrompt: true };
    for (const params of [{}, { [aspect.id]: "16:9" }, { [aspect.id]: "1:1 (Square)" }]) {
        const { fieldValues } = imageWorkflowFieldValues(
            { model: "qwen_image_2_1", prompt: "test", width: 1824, height: 1024 },
            [prompt, aspect] as never, params,
        );
        assert.equal(fieldValues[aspect.id], "16:9 (Widescreen)");
        assert.equal(fieldValues[prompt.id], "test");
    }
});

test("Legacy local mask plans merge source-node defaults with explicit fields and redact credentials in logs", async () => {
    const fields = [
        { id: "f_prompt", node: "1", input: "prompt", name: "Prompt", type: "text", isPrompt: true },
        { id: "f_style", node: "1", input: "style", name: "Style", type: "dropdown", default: "default", options: ["default", "cinematic"] },
        { id: "f_strength", node: "1", input: "strength", name: "Strength", type: "number", default: 0.25 },
        { id: "f_api", node: "1", input: "api_key", name: "API key", type: "text", default: "" },
    ];
    const savedParams = { f_style: "cinematic", f_strength: 0.8, f_api: "do-not-log" };
    const aiConfig = {
        channels: [{
            id: "test-channel",
            kind: "comfyui",
            models: [{
                name: "test-image",
                capability: "image",
                workflows: ["custom/test.json"],
                workflowRouting: { text: "custom/test.json" },
            }],
        }],
    };
    const project = {
        id: "project-test",
        revision: 1,
        nodes: [{ id: "source-node", type: "config", title: "Source", width: 340, height: 240, metadata: { smart: true, generationMode: "image", comfyParams: savedParams } }],
        connections: [],
    };
    const taskRecords = new Map<string, Record<string, any>>();
    let createdLog: Record<string, any> | undefined;
    const dispatcher = new CanvasImageDispatcher(
        { url: "http://127.0.0.1:17370" } as never,
        {
            tasks: {
                get: (id: string) => taskRecords.get(id) || null,
                list: () => [],
                create: (id: string, kind: string, input: Record<string, unknown>, params: Record<string, unknown>) => {
                    const record = { id, kind, status: "queued", progress: 0, input, params, result: null, error: null, createdAt: "", updatedAt: "" };
                    taskRecords.set(id, record);
                    return record;
                },
                update: (id: string, patch: Record<string, unknown>) => Object.assign(taskRecords.get(id)!, patch),
                addEvent: () => ({}),
            },
            media: { meta: () => null },
            settings: { get: (key: string) => key === "ai.config" ? aiConfig : undefined },
            logs: {
                create: (input: Record<string, unknown>) => { createdLog = { ...input, id: "log-test" }; return createdLog; },
                update: () => ({}),
            },
            projects: { get: () => project, applyOperations: () => ({}) },
        } as never,
        { supports: () => false } as never,
        { getConfig: () => ({ fields }) } as never,
    );

    // Only the legacy mask-edit fallback resolves local catalog defaults. Normal
    // Comfy channels use the engine's own definitions and never run a local graph.
    const plan = dispatcher.start({
        maskEdit: true,
        projectId: "project-test",
        nodeId: "source-node",
        model: "test-channel::test-image",
        prompt: "test prompt",
        clientTaskId: "task-test",
        params: { writeBackToTarget: true, f_strength: 0.9 },
    }, { onCompleted: () => {}, onFailed: () => {} });

    assert.equal(plan.executor, "comfy-workflow");
    const settings = (createdLog?.params as Record<string, any>)?.generationSettings as Record<string, any>;
    assert.deepEqual(settings, { workflowParameters: { Style: "cinematic", Strength: 0.9 } });
    assert.equal(JSON.stringify(createdLog?.params).includes("do-not-log"), false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const task = taskRecords.get("task-test")!;
    assert.equal(task.status, "failed");
    assert.match(task.error, /本地工作流模型已下线/);
    const plannedFields = task.input.params;
    assert.equal(plannedFields?.f_style, "cinematic");
    assert.equal(plannedFields?.f_strength, 0.9);
    assert.equal(plannedFields?.f_api, "do-not-log");
});

test("workflow 使用真实节点输入名映射 width/height 并拒绝旧尺寸", () => {
    const prompt = { id: "prompt", node: "7", input: "prompt", name: "Prompt", type: "text", isPrompt: true };
    const fields = [
        prompt,
        { id: "field-width", node: "7", input: "width", name: "宽度", type: "number" },
        { id: "field-height", node: "7", input: "height", name: "高度", type: "number" },
    ];
    const run = (params: Record<string, unknown> = {}) => imageWorkflowFieldValues(
        { model: "qwen_image_2_1", prompt: "test", width: 1024, height: 576, size: "16:9" }, fields as never, params,
    );
    const { fieldValues } = run();
    assert.deepEqual([fieldValues["field-width"], fieldValues["field-height"]], [1024, 576]);
    assert.throws(() => run({ "field-height": 1024 }), /与目标尺寸冲突/);
});

test("workflow 自定画幅结果按真实像素归档并回写，不因请求比例不同而失败", async () => {
    const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } }).png().toBuffer();
    const updates: Array<Record<string, unknown>> = [];
    let completed = 0, failed = 0;
    let written: Array<{ storageKey: string; width: number; height: number }> = [];
    const taskRecord = { ...task("square-output", {}, "running"), result: null as unknown };
    const dispatcher = dispatcherWith({
        tasks: { get: () => taskRecord, update: (_id: string, patch: Record<string, unknown>) => { updates.push(patch); Object.assign(taskRecord, patch); }, addEvent: () => ({}) },
        media: { read: async () => image },
    });
    (dispatcher as any).dispatch = async () => ({ taskId: "square-output", media: [{ url: "/media/square", storageKey: "image:square", mimeType: "image/png" }] });
    await (dispatcher as any).execute({ executor: "comfy-workflow", input: { size: "16:9" } }, taskRecord, {
        onCompleted: (result: { media: typeof written }) => { completed++; written = result.media; }, onFailed: () => { failed++; },
    });
    assert.equal(completed, 1);
    assert.equal(failed, 0);
    assert.equal(taskRecord.status, "succeeded");
    assert.deepEqual(written.map((item) => [item.storageKey, item.width, item.height]), [["image:square", 64, 64]]);
    assert.deepEqual((taskRecord.result as any).media.map((item: any) => [item.storageKey, item.width, item.height]), [["image:square", 64, 64]]);
    assert.equal(taskRecord.error, null);
    assert.equal(updates.some((patch) => patch.status === "failed"), false);
});

test("workflow 横图结果按真实像素写入任务并允许回写", async () => {
    const image = await sharp({ create: { width: 64, height: 36, channels: 3, background: "blue" } }).png().toBuffer();
    const taskRecord = { ...task("wide-output", {}, "running"), result: null as unknown };
    const dispatcher = dispatcherWith({ tasks: { get: () => taskRecord, update: (_id: string, patch: Record<string, unknown>) => Object.assign(taskRecord, patch), addEvent: () => ({}) }, media: { read: async () => image } });
    (dispatcher as any).dispatch = async () => ({ taskId: "wide-output", media: [{ url: "/media/wide", storageKey: "image:wide", mimeType: "image/png" }] });
    let written: Array<{ width: number; height: number }> = [];
    await (dispatcher as any).execute({ executor: "comfy-workflow", input: { size: "16:9" } }, taskRecord, {
        onCompleted: (result: { media: Array<{ width: number; height: number }> }) => { written = result.media; },
    });
    assert.equal(taskRecord.status, "succeeded");
    assert.deepEqual(written.map((item) => [item.width, item.height]), [[64, 36]]);
});

test("SVG 参考保留原件并以确定性 PNG 句柄送入模型", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 36"><rect width="64" height="36" fill="red"/></svg>');
    const media = new Map<string, { storageKey: string; mimeType: string; filePath: string }>([["image:source-svg", { storageKey: "image:source-svg", mimeType: "image/svg+xml", filePath: "source.svg" }]]);
    const stored = new Map<string, Buffer>();
    const events: Array<Record<string, unknown>> = [];
    const inputs = new ImageInputMedia({ url: "http://unused.local" } as never, {
        tasks: { addEvent: (_id: string, _type: string, event: Record<string, unknown>) => { events.push(event); } },
        media: {
            meta: (key: string) => media.get(key) || null,
            read: async (key: string) => key === "image:source-svg" ? svg : stored.get(key),
            store: (data: Buffer, options: { storageKey: string }) => { stored.set(options.storageKey, data); const entry = { storageKey: options.storageKey, mimeType: "image/png", filePath: "derived.png" }; media.set(entry.storageKey, entry); return entry; },
            url: (entry: { storageKey: string }) => `/media/${entry.storageKey}`,
        },
    } as never);
    const reference = { storageKey: "image:source-svg", mimeType: "image/svg+xml", name: "diagram.svg" };
    const first = await inputs.modelReference(reference, "task-svg");
    const again = await inputs.modelReference(reference, "task-svg");
    assert.equal(first.storageKey, again.storageKey);
    assert.equal(stored.size, 1);
    assert.equal(first.mimeType, "image/png");
    const dimensions = await sharp(stored.get(first.storageKey)!).metadata();
    assert.deepEqual([dimensions.width, dimensions.height], [64, 36]);
    assert.deepEqual(events[0], { sourceStorageKey: "image:source-svg", sourceName: "diagram.svg", submittedStorageKey: first.storageKey, mimeType: "image/png" });
});

test("OpenAI image children are released on both early return and HTTP failure", async (t) => {
    const input = { model: "gpt-image-2", prompt: "test" };
    const channel = { id: "api", kind: "api", apiFormat: "openai", baseUrl: "https://fixture.invalid", models: [{ name: input.model }] };
    const stores = {
        settings: { get: () => ({ channels: [channel] }) },
        tasks: { get: () => ({ status: "running" }) },
        media: { store: () => ({ storageKey: "image:output" }), url: () => "/media/output" },
    } as never;
    const providers = new ImageProviders(stores, {} as never, new ImageInputMedia({} as never, stores));
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
        assert.equal(url, "https://fixture.invalid/v1/images/generations");
        calls++;
        if (calls === 2) return new Response("failed", { status: 502 });
        return Response.json({ data: [{ b64_json: "aGVsbG8=" }] });
    });
    assert.equal((await providers.dispatchDirect(input, "one")).media[0].storageKey, "image:output");
    assert.deepEqual(providers.cancelChildren("one"), []);
    await assert.rejects(providers.dispatchDirect(input, "two"), /502/);
    assert.deepEqual(providers.cancelChildren("two"), []);
    assert.equal(calls, 2);
});

test("configured Muse image route preserves channel identity even when another channel has the same model", async t => {
    const model="muse-image";
    const aiConfig={channels:[
        {id:"wrong",kind:"api",apiFormat:"openai",baseUrl:"https://wrong.invalid",models:[{name:model,capability:"image"}]},
        {id:"muse",kind:"api",apiFormat:"openai",baseUrl:"https://muse.invalid/v1",apiKey:"fixture",models:[{name:model,capability:"image"}]},
    ]};
    const stores={settings:{get:()=>aiConfig},tasks:{get:()=>({status:"running"})},media:{store:()=>({storageKey:"image:output"}),url:()=>"/media/output"}} as never;
    const planner=new CanvasImagePlanner(stores,{supports:()=>false} as never,{} as never);
    const plan=planner.plan({model:"muse::"+model,prompt:"test",size:"16:9"});
    assert.equal(plan.executor,"direct-image");
    assert.equal(plan.input.params?.channelId,"muse");
    assert.equal(plan.input.size,"16:9");
    assert.equal(planner.plan(plan.input).input.params?.channelId,"muse");
    const providers=new ImageProviders(stores,{} as never,new ImageInputMedia({} as never,stores));
    t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
        assert.equal(url,"https://muse.invalid/v1/images/generations");
        assert.equal(new Headers(init.headers).get("authorization"),"Bearer fixture");
        return Response.json({data:[{b64_json:"aGVsbG8="}]});
    });
    assert.equal((await providers.dispatchDirect(plan.input,"muse-test")).media[0].storageKey,"image:output");
});

test("muse-image-2.0 与 muse-image 同走直连生图，不被当成执行引擎模型", () => {
    const model="muse-image-2.0";
    const aiConfig={channels:[
        {id:"muse2api-image",kind:"api",apiFormat:"openai",baseUrl:"http://127.0.0.1:18610",apiKey:"fixture",models:[{name:model,capability:"image"}]},
    ]};
    const stores={settings:{get:()=>aiConfig},tasks:{get:()=>({status:"running"})},media:{store:()=>({storageKey:"image:output"}),url:()=>"/media/output"}} as never;
    const planner=new CanvasImagePlanner(stores,{supports:()=>false} as never,{} as never);
    const plan=planner.plan({model:"muse2api-image::"+model,prompt:"test",size:"16:9"});
    assert.equal(plan.executor,"direct-image");
    assert.equal(plan.input.params?.channelId,"muse2api-image");
    assert.equal(plan.input.size,"16:9");
    assert.equal(planner.plan(plan.input).input.params?.channelId,"muse2api-image");
});

test("direct image cannot fall back to another account when model is missing or ambiguous", async t => {
    const config = { apiKey: "global-secret", channels: [
        { id: "a", kind: "api", baseUrl: "https://a.invalid", apiFormat: "openai", apiKey: "a-secret", models: [{ name: "gpt-image-2" }] },
        { id: "b", kind: "api", baseUrl: "https://b.invalid", apiFormat: "openai", apiKey: "", models: [{ name: "gpt-image-2" }] },
    ] };
    const stores = { settings: { get: () => config }, tasks: { get: () => ({ status: "running" }) }, media: { store: () => ({ storageKey: "image:output" }), url: () => "/media/output" } } as never;
    const planner = new CanvasImagePlanner(stores, { supports: () => true } as never, {} as never);
    assert.throws(() => planner.plan({ model: "gpt-image-2", prompt: "x" }), { code: "MODEL_AMBIGUOUS" });
    assert.throws(() => planner.plan({ model: "a::gpt-image-removed", prompt: "x" }), { code: "MODEL_NOT_FOUND" });
    const providers = new ImageProviders(stores, {} as never, new ImageInputMedia({} as never, stores));
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        calls++;
        assert.equal(url, "https://b.invalid/v1/images/generations");
        assert.equal(new Headers(init?.headers).get("authorization"), null);
        return Response.json({ data: [{ b64_json: "aGVsbG8=" }] });
    });
    await assert.rejects(providers.dispatchDirect({ model: "gpt-image-2", prompt: "test", params: { channelId: "removed" } }, "missing"), { code: "MODEL_NOT_FOUND" });
    await providers.dispatchDirect({ model: "gpt-image-2", prompt: "test", params: { channelId: "b" } }, "valid");
    assert.equal(calls, 1);
});

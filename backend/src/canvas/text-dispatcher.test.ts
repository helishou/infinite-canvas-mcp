import assert from "node:assert/strict";
import test from "node:test";

import { CanvasTextDispatcher, requestOpenAiText, resolveTextProvider, setHermesTextRunner } from "./text-dispatcher.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";

test("Codex text tasks resolve the selected channel without requiring an HTTP key", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "cli", kind: "codex-cli", models: [{ name: "native", capability: "text" }] }] });
        let kind = "", model = "";
        const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, async provider => { kind = provider.kind || ""; model = provider.model; assert.equal(provider.apiKey, ""); assert.equal(provider.baseUrl, ""); return "native result"; });
        const started = dispatcher.start({ model: "cli::native", prompt: "fixture" });
        const deadline = Date.now() + 1000;
        while (!['succeeded', 'failed'].includes(stores.tasks.get(started.taskId)?.status || "") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(kind, "codex-cli"); assert.equal(model, "native");
        assert.equal(stores.tasks.get(started.taskId)?.status, "succeeded");
        assert.equal((stores.tasks.get(started.taskId)?.result?.texts as any[])[0].content, "native result");
        let retried = 0;
        const resumed = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, async () => { retried++; return "duplicate"; });
        const interrupted = stores.tasks.create("cli-interrupted", "canvas-text", { model: "cli::native", prompt: "fixture" }, {});
        stores.tasks.update(interrupted.id, { status: "running" });
        resumed.resume(stores.tasks.get(interrupted.id)!);
        assert.equal(retried, 0); assert.equal(stores.tasks.get(interrupted.id)?.status, "failed");
        assert.match(stores.tasks.get(interrupted.id)?.error || "", /未自动重跑/);
    } finally { db.close(); }
});

test("OpenAI Responses 请求携带参考图并解析 output_text", async () => {
    const originalFetch = globalThis.fetch;
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        seenBody = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({ output_text: "可见角色特征" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
        const result = await requestOpenAiText({
            id: "test::gpt-5-5",
            name: "Test / gpt-5-5",
            baseUrl: "http://127.0.0.1:8000/v1",
            apiKey: "test-key",
            apiFormat: "openai",
            model: "gpt-5-5",
            systemPrompt: "",
            reasoningEffort: "high",
        }, "只分析可见内容", ["data:image/png;base64,AA=="]);
        assert.equal(result, "可见角色特征");
        assert.equal(seenUrl, "http://127.0.0.1:8000/v1/responses");
        assert.equal(seenBody.model, "gpt-5-5");
        assert.equal((seenBody.reasoning as Record<string, unknown>).effort, "high");
        assert.match(JSON.stringify(seenBody.input), /data:image\/png;base64,AA==/);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("Responses 不可用时回退 Chat Completions", async () => {
    const originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
        seen.push(String(url));
        if (seen.length === 1) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ choices: [{ message: { content: "回退成功" } }] }), { status: 200 });
    }) as typeof fetch;
    try {
        const result = await requestOpenAiText({ id: "test::gpt-5-5", name: "Test / gpt-5-5", baseUrl: "http://127.0.0.1:8000", apiKey: "test-key", apiFormat: "openai", model: "gpt-5-5", systemPrompt: "", reasoningEffort: "auto" }, "分析", []);
        assert.equal(result, "回退成功");
        assert.deepEqual(seen, ["http://127.0.0.1:8000/v1/responses", "http://127.0.0.1:8000/v1/chat/completions"]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("文本渠道解析透传视觉声明与稳定标识", () => {
    const aiConfig = { channels: [{
        id: "c1", name: "主渠道", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "k", apiFormat: "openai",
        models: [
            { name: "vision-model", capability: "text", supportsImages: true },
            { name: "text-model", capability: "text", supportsImages: false },
            { name: "auto-model", capability: "text" },
        ],
    }] };
    const vision = resolveTextProvider(aiConfig, "c1::vision-model");
    assert.equal(vision.id, "c1::vision-model");
    assert.equal(vision.name, "主渠道 / vision-model");
    assert.equal(vision.supportsImages, true);
    assert.equal(resolveTextProvider(aiConfig, "c1::text-model").supportsImages, false);
    assert.equal("supportsImages" in resolveTextProvider(aiConfig, "c1::auto-model"), false, "未声明时保持自动探测");
});

test("渠道自定义请求头随文本请求发送，且不覆盖内置鉴权头", async () => {
    const originalFetch = globalThis.fetch;
    let seen: Record<string, string> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        seen = init?.headers as Record<string, string>;
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    }) as typeof fetch;
    try {
        const provider = resolveTextProvider({ channels: [{
            id: "c1", name: "OpenCode Go", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "k", apiFormat: "openai-chat",
            headers: { "x-opencode-session": "canvas-session", Authorization: "custom" },
            models: [{ name: "kimi-k3", capability: "text" }],
        }] }, "c1::kimi-k3");
        assert.equal(provider.headers?.["x-opencode-session"], "canvas-session");
        assert.equal(await requestOpenAiText(provider, "hi", []), "ok");
        assert.equal(seen["x-opencode-session"], "canvas-session");
        assert.equal(seen.Authorization, "Bearer k");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("渠道声明仅文本时，带图文本任务在请求模型前失败", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    let calls = 0;
    let task: any;
    const project = { id: "p", revision: 1, nodes: [{ id: "source", type: "config", metadata: {} }], connections: [] };
    const stores: any = {
        tasks: {
            get: (id: string) => id === task?.id ? task : undefined,
            list: () => [],
            create: (id: string, kind: string, input: unknown, params: unknown) => { task = { id, kind, input, params, status: "queued", progress: 0, createdAt: "", updatedAt: "" }; return task; },
            update: (_id: string, patch: Record<string, unknown>) => { task = { ...task, ...patch }; return task; },
            addEvent: () => undefined,
        },
        settings: { get: () => ({ channels: [{ id: "c", name: "C", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "k", apiFormat: "openai", models: [{ name: "mystery-model", capability: "text", supportsImages: false }] }] }) },
        projects: { get: () => project, applyOperations: () => project },
        logs: { create: () => ({ id: "log" }), update: () => undefined, list: () => [], get: () => null },
        media: {
            meta: () => ({ storageKey: "image:ref" }),
            read: async () => png,
            store: () => { throw new Error("已有存储的参考图不应重新入库"); },
            url: () => "/media/ref",
        },
    };
    const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, async () => { calls++; return "不应调用"; });
    dispatcher.start({ projectId: "p", nodeId: "source", model: "c::mystery-model", prompt: "看图", clientTaskId: "blocked-image", references: [{ storageKey: "image:ref", name: "ref.png", mimeType: "image/png" }] });
    for (let index = 0; index < 100 && !["succeeded", "failed"].includes(task?.status); index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(task.status, "failed");
    assert.match(task.error, /不支持图片输入/);
    assert.match(task.error, /标记为支持图片/);
    assert.equal(calls, 0, "确认不支持时不得发出带图请求");
});

test("文本任务完成后原子追加结果节点并连接源配置节点", async () => {
    const taskId = "canvas-text-test";
    let task: any;
    const applied: Array<Record<string, unknown>> = [];
    const project = {
        id: "project-1",
        revision: 7,
        nodes: [{ id: "config-1", type: "config", title: "角色卡反推", position: { x: 10, y: 20 }, width: 320, height: 240, metadata: { runtimeTaskId: taskId } }],
        connections: [],
    };
    const stores: any = {
        tasks: {
            get: (id: string) => id === taskId ? task : undefined,
            list: () => [],
            create: (id: string, kind: string, input: unknown, params: unknown) => { task = { id, kind, input, params, status: "queued", progress: 0, createdAt: "", updatedAt: "" }; return task; },
            update: (_id: string, patch: Record<string, unknown>) => { task = { ...task, ...patch }; return task; },
            addEvent: () => undefined,
        },
        settings: {
            get: () => ({ channels: [{ id: "channel-1", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "test-key", apiFormat: "openai", models: [{ name: "gpt-5-5" }] }] }),
        },
        projects: {
            get: () => project,
            applyOperations: (_id: string, _revision: number, operations: Array<Record<string, unknown>>) => { applied.push(...operations); return project; },
        },
        logs: { create: () => ({ id: "log" }), update: () => undefined, list: () => [], get: () => null },
        media: { read: () => Buffer.from([0]), store: () => ({ storageKey: "image:stored", url: "/media/stored" }) },
    };
    const dispatcher = new CanvasTextDispatcher({ url: "http://127.0.0.1:17370" } as any, stores, async () => "脸部与服装特征");
    const started = dispatcher.start({
        projectId: project.id,
        nodeId: "config-1",
        model: "channel-1::gpt-5-5",
        prompt: "分析参考图",
        clientTaskId: taskId,
        resultPolicy: "append",
    });
    assert.equal(started.executor, "direct-text");
    for (let index = 0; index < 50 && !["succeeded", "failed"].includes(task?.status); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(task.status, "succeeded");
    const added = applied.find((operation) => operation.type === "add_node") as any;
    assert.equal(added.nodeType, "text");
    assert.equal(added.metadata.content, "脸部与服装特征");
    assert.ok(applied.some((operation) => operation.type === "connect_nodes" && operation.fromNodeId === "config-1" && operation.toNodeId === added.id));
    assert.ok(applied.some((operation) => operation.type === "update_node" && operation.id === "config-1"));
});

function liveFixture(t: import("node:test").TestContext, request: (...args: any[]) => Promise<string>) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [{ id: "source", type: "config", metadata: {} }], connections: [] });
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "c", baseUrl: "http://unused.local/v1", apiKey: "test", models: [{ name: "gpt-5-5" }] }] });
    const dispatcher = new CanvasTextDispatcher({ url: "http://unused.local" } as any, stores, request);
    const input = { projectId: "p", nodeId: "source", model: "c::gpt-5-5", prompt: "测试", clientTaskId: "original" };
    const metadata = () => (db.getCanvasProject("p")!.nodes as Array<{ metadata: Record<string, unknown> }>)[0].metadata;
    return { db, stores, dispatcher, input, metadata };
}

async function settle(db: BackendDatabase, id: string) {
    for (let i = 0; i < 100 && ["queued", "running"].includes(db.getTask(id)!.status); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(!["queued", "running"].includes(db.getTask(id)!.status), "测试任务没有进入终态");
}

test("无 MCP 预写也绑定文本任务，重试换绑新 ID 并回写结果；重复请求不新增版本", async (t) => {
    let calls = 0;
    const { db, dispatcher, input, metadata } = liveFixture(t, async () => { if (++calls === 1) throw new Error("模拟首次失败"); return "重试结果"; });
    const first = dispatcher.start(input);
    assert.equal(metadata().runtimeTaskId, first.taskId);
    assert.equal(metadata().status, "loading");
    const revision = db.getCanvasProject("p")!.revision;
    assert.equal(dispatcher.start(input).taskId, first.taskId);
    assert.equal(db.getCanvasProject("p")!.revision, revision);
    await settle(db, first.taskId);
    assert.equal(metadata().status, "error");
    const retried = dispatcher.retry(db.getTask(first.taskId)!);
    assert.notEqual(retried.id, first.taskId);
    assert.equal(metadata().runtimeTaskId, retried.id);
    await settle(db, retried.id);
    assert.equal(metadata().status, "success");
    assert.equal(metadata().generationTaskId, retried.id);
    assert.equal(metadata().runtimeTaskId, undefined);
    assert.equal(calls, 2);
    assert.equal((db.getCanvasProject("p")!.nodes as Array<{ metadata: Record<string, unknown> }>)[1].metadata.content, "重试结果");
    const commits = db.readCanvasChanges("p", 0).commits;
    assert.ok(commits.some((commit) => commit.operationId === `text-task-bind:${retried.id}`));
});

test("取消后提供方迟到成功不回写、不改终态、不继续批量请求", async (t) => {
    let release!: (text: string) => void, started!: () => void, calls = 0;
    const requested = new Promise<void>((resolve) => { started = resolve; });
    const { db, dispatcher, input, metadata } = liveFixture(t, () => { calls++; started(); return new Promise((resolve) => { release = resolve; }); });
    dispatcher.start({ ...input, count: 2 });
    await requested;
    dispatcher.cancel(input.clientTaskId);
    const before = db.getCanvasProject("p");
    release("不应显示的迟到结果");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(db.getTask(input.clientTaskId)!.status, "cancelled");
    assert.equal(metadata().status, "cancelled");
    assert.equal(db.listGenerationLogs({ runtimeTaskId: input.clientTaskId, limit: 1 })[0]?.status, "cancelled");
    assert.equal(calls, 1);
    assert.deepEqual(db.getCanvasProject("p"), before);
});

test("恢复失去绑定的旧任务不调用模型、不接管新任务；无目标不建任务", (t) => {
    let calls = 0;
    const { db, stores, dispatcher, input } = liveFixture(t, async () => { calls++; return "不应调用"; });
    const old = stores.tasks.create("old", "canvas-text", input, {});
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_node", id: "source", metadata: { runtimeTaskId: "new", status: "loading" } }], { runtimeWrite: true });
    const before = db.getCanvasProject("p");
    dispatcher.resume(old);
    assert.equal(calls, 0);
    assert.equal(db.getTask(old.id)!.status, "failed");
    assert.deepEqual(db.getCanvasProject("p"), before);
    assert.throws(() => dispatcher.start({ ...input, nodeId: "missing" }), /目标不存在/);
    assert.equal(db.getTask(input.clientTaskId), null);
});

test("绑定持久化失败不调用模型，恢复时也不能盲目重绑", (t) => {
    let calls = 0;
    const { db, stores, dispatcher, input } = liveFixture(t, async () => { calls++; return "不应调用"; });
    stores.projects.applyOperations = () => { throw new Error("模拟落库失败"); };
    const before = db.getCanvasProject("p");
    assert.throws(() => dispatcher.start(input), /模拟落库失败/);
    assert.equal(calls, 0);
    assert.equal(db.getTask(input.clientTaskId)!.status, "failed");
    assert.deepEqual(db.getCanvasProject("p"), before);
});

test("插件文本任务通过统一执行器保留本次系统提示词", async (t) => {
    let systemPrompt = "";
    const { db, dispatcher, input } = liveFixture(t, async (provider: any) => {
        systemPrompt = provider.systemPrompt;
        return "强化结果";
    });
    dispatcher.start({ ...input, clientTaskId: "plugin-text", params: { systemPrompt: "只返回优化后的中文提示词" } });
    await settle(db, "plugin-text");
    assert.equal(systemPrompt, "只返回优化后的中文提示词");
    assert.equal(db.getTask("plugin-text")!.status, "succeeded");
});

test("原生文本任务登记生成日志并在成功时写入输出文本", async (t) => {
    const { db, stores, dispatcher, input } = liveFixture(t, async () => "日志里的文本");
    dispatcher.start({ ...input, clientTaskId: "logged-text" });
    await settle(db, "logged-text");
    const log = stores.logs.list({ projectId: "p", runtimeTaskId: "logged-text", limit: 1 })[0];
    assert.ok(log, "原生文本任务应写入生成日志");
    assert.equal(log.platform, "canvas-text");
    assert.equal(log.status, "success");
    assert.equal(log.prompt, "测试");
    assert.equal(log.nodeId, "source");
    assert.equal(log.taskMode, "t2t");
    assert.equal(String((log.outputs[0] || {}).text || ""), "日志里的文本");
    assert.ok(log.durationMs >= 0);
});

test("原生文本任务失败时生成日志同步失败并保留错误", async (t) => {
    const { db, stores, dispatcher, input } = liveFixture(t, async () => { throw new Error("渠道不可用"); });
    dispatcher.start({ ...input, clientTaskId: "failed-text" });
    await settle(db, "failed-text");
    const log = stores.logs.list({ runtimeTaskId: "failed-text", limit: 1 })[0];
    assert.equal(log?.status, "failed");
    assert.match(log?.error || "", /渠道不可用/);
});

test("调用方已登记日志时不再重复写入", async (t) => {
    const { db, stores, dispatcher, input } = liveFixture(t, async () => "插件结果");
    dispatcher.start({ ...input, clientTaskId: "plugin-managed-log", params: { generationLogHandled: true } });
    await settle(db, "plugin-managed-log");
    assert.equal(stores.logs.list({ runtimeTaskId: "plugin-managed-log", limit: 1 }).length, 0);
});

test("插件登记的文本任务重试时由 Backend 为新任务补登记日志", async (t) => {
    let calls = 0;
    const { db, stores, dispatcher, input } = liveFixture(t, async () => { if (++calls === 1) throw new Error("首次失败"); return "重试结果"; });
    dispatcher.start({ ...input, clientTaskId: "plugin-log-retry", params: { generationLogHandled: true } });
    await settle(db, "plugin-log-retry");
    assert.equal(stores.logs.list({ runtimeTaskId: "plugin-log-retry", limit: 1 }).length, 0);
    const retried = dispatcher.retry(db.getTask("plugin-log-retry")!);
    await settle(db, retried.id);
    const log = stores.logs.list({ runtimeTaskId: retried.id, limit: 1 })[0];
    assert.equal(log?.status, "success");
    assert.equal(String((log?.outputs[0] || {}).text || ""), "重试结果");
});

test("文本结果重试通过 Backend 原位更新目标节点，不重复创建结果", async (t) => {    const { db, dispatcher, input } = liveFixture(t, async () => "原位重试结果");
    db.applyCanvasProjectOperations("p", undefined, [{
        type: "add_node", nodeType: "text", id: "text-result", title: "旧结果",
        position: { x: 420, y: 0 }, width: 340, height: 240,
        metadata: { content: "旧文本", status: "success" },
    }, { type: "connect_nodes", id: "source-result", fromNodeId: "source", toNodeId: "text-result" }] as never);
    dispatcher.start({ ...input, clientTaskId: "retry-in-place", params: { targetTextNodeId: "text-result" } });
    await settle(db, "retry-in-place");
    const project = db.getCanvasProject("p")!;
    const nodes = project.nodes as Array<{ id: string; metadata: Record<string, unknown> }>;
    assert.equal(nodes.length, 2);
    assert.equal(nodes.find((node) => node.id === "text-result")!.metadata.content, "原位重试结果");
    assert.deepEqual(nodes.find((node) => node.id === "source")!.metadata.generatedTextResultIds, ["text-result"]);
    assert.throws(() => dispatcher.start({ ...input, clientTaskId: "missing-target", params: { targetTextNodeId: "missing" } }), /结果节点不存在/);
    assert.equal(db.getTask("missing-target"), null);
});

// 复制智能节点会把它元数据里指向自身的 generatedTextResultIds/primaryTextNodeId
// 原样克隆进副本（指向的是被复制的原节点）。运行副本时若把这份 id 当「旧结果」
// 清理，就会把原节点删掉——曾在线上复现：复制 → 运行副本 → 原节点消失。
test("复制智能节点后运行副本，不把被复制的原节点当旧结果删除", async (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [
        { id: "original", type: "config", metadata: { smart: true, generatedTextResultIds: ["original"], primaryTextNodeId: "original" } },
        { id: "copy", type: "config", metadata: { smart: true, generatedTextResultIds: ["original"], primaryTextNodeId: "original" } },
    ], connections: [] });
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "c", baseUrl: "http://unused.local/v1", apiKey: "test", models: [{ name: "gpt-5-5" }] }] });
    const dispatcher = new CanvasTextDispatcher({ url: "http://unused.local" } as any, stores, async () => "副本结果");
    dispatcher.start({ projectId: "p", nodeId: "copy", model: "c::gpt-5-5", prompt: "测试", clientTaskId: "copy-run" });
    await settle(db, "copy-run");
    assert.equal(db.getTask("copy-run")!.status, "succeeded");
    const nodes = db.getCanvasProject("p")!.nodes as Array<{ id: string; type: string; metadata: Record<string, unknown> }>;
    const original = nodes.find((node) => node.id === "original");
    assert.ok(original, "被复制的原节点必须保留");
    assert.deepEqual(original.metadata.generatedTextResultIds, ["original"]);
    // 智能节点文本结果原位写回副本自身，不得波及原节点。
    const copy = nodes.find((node) => node.id === "copy")!;
    assert.equal(copy.metadata.content, "副本结果");
    assert.deepEqual(copy.metadata.generatedTextResultIds, ["copy"]);
    assert.equal(nodes.length, 2);
});

test("Hermes 渠道文本任务由注入的导演运行时执行", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "hermes-local", kind: "hermes", name: "Hermes", models: [{ name: "opencode-go:deepseek-v4.1-flash", capability: "text" }] }] });
        let seen = "";
        const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, async () => { throw new Error("不应走 OpenAI 通道"); });
        dispatcher.setHermesRunner(async request => { seen = `${request.model}:${request.prompt.slice(0, 10)}`; return "  导演 agent 的分镜  "; });
        const started = dispatcher.start({ model: "hermes-local::opencode-go:deepseek-v4.1-flash", prompt: "生成分镜草案" });
        const deadline = Date.now() + 1000;
        while (!['succeeded', 'failed'].includes(stores.tasks.get(started.taskId)?.status || "") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(seen, "opencode-go:deepseek-v4.1-flash:生成分镜草案");
        assert.equal(stores.tasks.get(started.taskId)?.status, "succeeded");
        assert.equal((stores.tasks.get(started.taskId)?.result?.texts as any[])[0].content, "导演 agent 的分镜");
    } finally { db.close(); }
});

test("Hermes 渠道未注入运行时、或带图片参考时给出明确报错", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "hermes-local", kind: "hermes", models: [{ name: "m", capability: "text" }] }] });
        const bare = new CanvasTextDispatcher({ url: "http://unused" } as any, stores);
        const missing = bare.start({ model: "hermes-local::m", prompt: "p" });
        const deadline = Date.now() + 1000;
        while (!['succeeded', 'failed'].includes(stores.tasks.get(missing.taskId)?.status || "") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.match(stores.tasks.get(missing.taskId)?.error || "", /Hermes 运行时不可用/);

        const withImages = new CanvasTextDispatcher({ url: "http://unused" } as any, stores);
        withImages.setHermesRunner(async () => "unused");
        const started = withImages.start({ model: "hermes-local::m", prompt: "p", references: [{ name: "ref.png", dataUrl: "data:image/png;base64,AA==" }] });
        const deadline2 = Date.now() + 1000;
        while (!['succeeded', 'failed'].includes(stores.tasks.get(started.taskId)?.status || "") && Date.now() < deadline2) await new Promise(resolve => setTimeout(resolve, 5));
        assert.match(stores.tasks.get(started.taskId)?.error || "", /暂不支持图片参考/);
    } finally { db.close(); }
});

test("resolveTextProvider 校验 Hermes 渠道模型必须登记为 text", () => {
    const config = { channels: [{ id: "hermes-local", kind: "hermes", models: [{ name: "vision-only", capability: "image" }] }] };
    assert.throws(() => resolveTextProvider(config, "hermes-local::vision-only"), /只能使用已登记的文本模型/);
});

test("段提示词撰写任务（projectId+segmentId、无 nodeId）落任务与日志并归段计数，失败终态保留真实错误", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", {
            channels: [{ id: "c1", name: "主渠道", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "test-key", apiFormat: "openai", models: [{ name: "m1", capability: "text" }] }],
        });
        const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, async () => { throw new Error("local is not ready; switch or start it"); });
        const started = dispatcher.start({ model: "c1::m1", prompt: "撰写提示词 fixture", projectId: "canvas-ep", segmentId: "E01-SEG01", count: 1 });
        const deadline = Date.now() + 3000;
        while (stores.tasks.get(started.taskId)?.status !== "failed" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        const task = stores.tasks.get(started.taskId)!;
        assert.equal(task.status, "failed", "撰写失败必须落 failed 终态");
        assert.match(task.error || "", /local is not ready/, "任务错误列保留真实失败原因");
        assert.equal(task.projectId, "canvas-ep", "任务按 projectId 归属，底部按画布聚合必须能数到");
        assert.equal(task.segmentId, "E01-SEG01", "任务按 segmentId 归属，段状态须能按段消费");
        assert.equal(task.nodeId, undefined, "段撰写不带 nodeId，不得触发画布节点回写");
        const logs = stores.logs.list({ projectId: "canvas-ep", platform: "canvas-text", segmentId: "E01-SEG01", limit: 10 });
        assert.equal(logs.length, 1, "须产生一条归属该段的 canvas-text 日志供底部计数与对账");
        assert.equal(logs[0].status, "failed");
        assert.match(logs[0].error || "", /local is not ready/);
        assert.equal(logs[0].nodeId, undefined);
    } finally { db.close(); }
});

test("Hermes 直连文本收到取消信号，已取消请求不重复提交", async () => {
    const controller = new AbortController();
    const provider = resolveTextProvider({ channels: [{ id: "hermes", kind: "hermes", models: [{ name: "test", capability: "text" }] }] }, "hermes::test");
    let calls = 0;
    setHermesTextRunner(async ({ signal }) => {
        calls++;
        assert.equal(signal, controller.signal);
        return new Promise<string>((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        });
    });
    const result = requestOpenAiText(provider, "test", [], controller.signal);
    controller.abort();
    await assert.rejects(result, { name: "AbortError" });
    await assert.rejects(requestOpenAiText(provider, "test", [], controller.signal), { name: "AbortError" });
    assert.equal(calls, 1);
});

test("text model identity and credentials cannot fall back to a different configured channel", () => {
    const config = { apiKey: "must-not-leak", baseUrl: "https://global.invalid", channels: [
        { id: "a", baseUrl: "https://a.invalid", apiKey: "a-key", models: [{ name: "same" }] },
        { id: "b", baseUrl: "http://127.0.0.1:8000", apiKey: "", models: [{ name: "same" }] },
    ] };
    assert.throws(() => resolveTextProvider(config, "same"), { code: "MODEL_AMBIGUOUS" });
    assert.throws(() => resolveTextProvider(config, "a::removed"), { code: "MODEL_NOT_FOUND" });
    assert.throws(() => resolveTextProvider(config, "removed"), { code: "MODEL_NOT_FOUND" });
    assert.equal(resolveTextProvider(config, "b::same").apiKey, "");
    assert.equal(resolveTextProvider(config, "a::same").apiKey, "a-key");
});


test("无画布节点的相同拆镜输入在途去重，不重复提交上游模型", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "hermes", kind: "hermes", models: [{ name: "test", capability: "text" }] }] });
        let calls = 0;
        const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, undefined, 60_000);
        dispatcher.setHermesRunner(async () => {
            calls++;
            return new Promise<string>(() => {}); // 故意挂起，模拟上游不返回
        });
        const input = { model: "hermes::test", prompt: "相同拆镜批次 1" };
        const first = dispatcher.start(input);
        const second = dispatcher.start(input);
        assert.equal(second.taskId, first.taskId);
        assert.equal(calls, 0); // 异步 execute 尚未进入 runner
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(calls, 1);
        dispatcher.cancel(first.taskId);
    } finally { db.close(); }
});

test("Hermes 无产出看门狗终止挂起文本任务并给出可操作诊断", async () => {
    const db = new BackendDatabase(":memory:");
    try {
        const stores = createStores(db);
        stores.settings.set("ai.config", { channels: [{ id: "hermes", kind: "hermes", models: [{ name: "test", capability: "text" }] }] });
        let aborted = false;
        const dispatcher = new CanvasTextDispatcher({ url: "http://unused" } as any, stores, undefined, 60);
        dispatcher.setHermesRunner(async ({ signal }) => new Promise<string>((_resolve, reject) => {
            signal?.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
        }));
        const started = dispatcher.start({ model: "hermes::test", prompt: "挂起批次" });
        const deadline = Date.now() + 3000;
        while (stores.tasks.get(started.taskId)?.status === "running" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        const task = stores.tasks.get(started.taskId);
        assert.equal(task?.status, "failed");
        assert.match(task?.error || "", /HERMES_TEXT_TASK_STALLED/);
        assert.equal(aborted, true);
    } finally { db.close(); }
});

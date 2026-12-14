import assert from "node:assert/strict";
import test from "node:test";
import { LoopAgent, isLoopThread, LOOP_THREAD_PREFIX, parseChatCompletionsStream, type LoopSettings } from "./loop-agent.js";

const LOOP_CHANNEL = {
    id: "loop-test", name: "测试自托管", kind: "agent-loop",
    baseUrl: "https://example.test/v1", apiKey: "test-key",
    models: [{ name: "test-model", capability: "text" }],
};

function memorySettings(config: unknown = { channels: [LOOP_CHANNEL] }): LoopSettings {
    const map = new Map<string, unknown>([["ai.config", config]]);
    return { get: (key) => map.get(key), set: (key, value) => { map.set(key, value); } };
}

function sseStream(chunks: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
        },
    });
}

const deltaChunk = (delta: unknown) => JSON.stringify({ choices: [{ delta }] });

function fetchQueue(responses: Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> }>) {
    const calls: Array<{ url: string; body: unknown }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
        calls.push({ url: String(input), body: init?.body ? JSON.parse(init.body) : undefined });
        const next = responses.shift();
        if (!next) throw new Error("fetch 队列耗尽：runLoop 发起了预期外的模型请求");
        const chunks = [deltaChunk({ role: "assistant", content: next.text ?? "" })];
        if (next.toolCalls?.length) {
            next.toolCalls.forEach((call, index) => {
                chunks.push(deltaChunk({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] }));
                chunks.push(deltaChunk({ tool_calls: [{ index, function: { arguments: call.arguments } }] }));
            });
        }
        chunks.push(JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }));
        return { ok: true, status: 200, body: sseStream(chunks) } as Response;
    }) as typeof fetch;
    return {
        calls,
        restore: () => { globalThis.fetch = original; },
    };
}

function stubMcp(agent: LoopAgent, tools: Array<{ name: string; description?: string }>, results: Record<string, unknown> = { ok: true }) {
    const state = agent as unknown as { mcp?: Promise<unknown> };
    state.mcp = Promise.resolve({
        listTools: async () => ({ tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: { type: "object", properties: {} } })) }),
        callTool: async ({ name }: { name: string }) => ({ content: [{ type: "text", text: JSON.stringify(results[name] ?? { tool: name }) }] }),
    });
}

async function runTurn(agent: LoopAgent, threadId: string, emit: (type: string, payload: unknown) => void = () => undefined) {
    return agent.run("把第三集分镜改一下", emit, [], { threadId, cwd: process.cwd(), model: "loop-test::test-model", permissionMode: "full" });
}

test("loop 线程 id 前缀判定", () => {
    assert.equal(isLoopThread(`${LOOP_THREAD_PREFIX}abc`), true);
    assert.equal(isLoopThread("hermes-abc"), false);
    assert.equal(isLoopThread(""), false);
});

test("SSE 解析：文本增量、跨 chunk 分裂的 tool_calls 与 usage", async () => {
    const stream = sseStream([
        deltaChunk({ content: "你好" }),
        deltaChunk({ content: "，世界" }),
        deltaChunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "canvas_get_state", arguments: "" } }] }),
        deltaChunk({ tool_calls: [{ index: 0, function: { arguments: '{"node' } }] }),
        deltaChunk({ tool_calls: [{ index: 0, function: { arguments: 'Ids":[]}' } }] }),
        deltaChunk({ tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "production_get_source", arguments: "{}" } }] }),
        JSON.stringify({ choices: [{ delta: {} }], usage: { total_tokens: 9 } }),
    ]);
    const parsed = await parseChatCompletionsStream(stream);
    assert.equal(parsed.text, "你好，世界");
    assert.deepEqual(parsed.toolCalls, [
        { id: "call_1", name: "canvas_get_state", arguments: '{"nodeIds":[]}' },
        { id: "call_2", name: "production_get_source", arguments: "{}" },
    ]);
    assert.deepEqual(parsed.usage, { total_tokens: 9 });
});

test("线程落盘：start/list/read/archive 走 settings 索引", () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    assert.equal(isLoopThread(thread.id), true);
    assert.equal(thread.source, "loop");
    assert.deepEqual(agent.list(process.cwd()).data.map((item) => item.id), [thread.id]);
    const read = agent.read(thread.id, process.cwd());
    assert.equal(read.thread.id, thread.id);
    assert.deepEqual(read.messages, []);
    agent.archive(thread.id, process.cwd());
    assert.deepEqual(agent.list(process.cwd()).data, []);
});

test("running 回合残留会被标记 interrupted 后放行", () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    const stored = settings.get(`agent.loop.thread:${thread.id}`) as { version: 1; id: string; cwd: string; model: string; preview: string; createdAt: number; updatedAt: number; turns: Array<{ id: string; status: string; prompt: string; display: unknown[] }> };
    stored.turns.push({ id: "ghost-turn", status: "running", prompt: "x", display: [] });
    settings.set(`agent.loop.thread:${thread.id}`, stored);
    const read = agent.read(thread.id, process.cwd());
    assert.equal(read.thread.status, "interrupted");
});

test("一轮工具调用后收尾：只读工具直调、消息回传、事件词表完整", async () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    stubMcp(agent, [{ name: "canvas_get_state" }, { name: "production_edit" }]);
    const queue = fetchQueue([
        { text: "先读画布状态。", toolCalls: [{ id: "call_1", name: "canvas_get_state", arguments: "{}" }] },
        { text: "改好了。" },
    ]);
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    const events: Array<{ type: string; item?: { type?: string; tool?: string } }> = [];
    try {
        const result = await runTurn(agent, thread.id, (type, payload) => {
            const value = payload as { type?: string; item?: { type?: string; tool?: string } };
            events.push({ type, ...value });
        });
        assert.equal(result.status, "completed");
        assert.equal(result.text, "改好了。");
        assert.equal(queue.calls.length, 2);
        const secondBody = queue.calls[1].body as { messages: Array<{ role: string; tool_call_id?: string }> };
        assert.ok(secondBody.messages.some((message) => message.role === "tool" && message.tool_call_id === "call_1"));
        const started = events.filter((event) => event.type === "item.started" && event.item?.tool === "canvas_get_state");
        assert.ok(started.length, "应发出 mcp_tool_call item.started");
        assert.ok(events.some((event) => event.type === "agent_done"));
        const stored = settings.get(`agent.loop.thread:${thread.id}`) as { turns: Array<{ status: string; display: Array<{ role: string }> }> };
        assert.equal(stored.turns.at(-1)?.status, "completed");
        assert.ok(stored.turns.at(-1)?.display.some((message) => message.role === "tool"));
    } finally {
        queue.restore();
    }
});

test("permissionMode=request 时写类工具走审批，acceptForSession 后同类调用放行", async () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    stubMcp(agent, [{ name: "production_edit" }]);
    const queue = fetchQueue([
        { toolCalls: [{ id: "call_1", name: "production_edit", arguments: "{}" }] },
        { toolCalls: [{ id: "call_2", name: "production_edit", arguments: "{}" }] },
        { text: "完成。" },
    ]);
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    let approvalRequestId = "";
    const capture = (type: string, payload: unknown) => {
        const value = payload as { requestId?: string };
        if (type === "codex_approval" && value.requestId) approvalRequestId = value.requestId;
    };
    const run = agent.run("提交修改", capture, [], {
        threadId: thread.id, cwd: process.cwd(), model: "loop-test::test-model", permissionMode: "request",
    });
    // 等审批事件发出后再裁决；acceptForSession 让第二次同类调用免审批。
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(approvalRequestId.startsWith("loop-approval-"));
    assert.equal(agent.resolveApproval(approvalRequestId, "acceptForSession"), true);
    const result = await run;
    assert.equal(result.status, "completed");
    assert.equal(queue.calls.length, 3);
    queue.restore();
});

test("审批 decline 时工具不执行，模型收到拒绝说明", async () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    let called = false;
    const state = agent as unknown as { mcp?: Promise<unknown> };
    state.mcp = Promise.resolve({
        listTools: async () => ({ tools: [{ name: "production_edit", inputSchema: { type: "object", properties: {} } }] }),
        callTool: async () => { called = true; return { content: [{ type: "text", text: "{}" }] }; },
    });
    const queue = fetchQueue([
        { toolCalls: [{ id: "call_1", name: "production_edit", arguments: "{}" }] },
        { text: "好的，不改了。" },
    ]);
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    let approvalRequestId = "";
    const capture = (type: string, payload: unknown) => {
        const value = payload as { requestId?: string };
        if (type === "codex_approval" && value.requestId) approvalRequestId = value.requestId;
    };
    const run = agent.run("提交修改", capture, [], {
        threadId: thread.id, cwd: process.cwd(), model: "loop-test::test-model", permissionMode: "request",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(agent.resolveApproval(approvalRequestId, "decline"), true);
    const result = await run;
    assert.equal(result.status, "completed");
    assert.equal(called, false, "decline 后不应执行工具");
    const secondBody = queue.calls[1].body as { messages: Array<{ role: string; content?: unknown }> };
    assert.ok(JSON.stringify(secondBody.messages).includes("用户拒绝"));
    queue.restore();
});

test("interrupt 中止运行中的回合并落盘 interrupted", async () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    stubMcp(agent, [{ name: "canvas_get_state" }]);
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { signal?: AbortSignal }) => {
        // 永不主动出数据的流；只有 abort 信号能结束它，验证 interrupt 真的掐断了读取。
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                if (signal) signal.addEventListener("abort", () => controller.close(), { once: true });
            },
        });
        return { ok: true, status: 200, body } as Response;
    }) as typeof fetch;
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    const run = agent.run("慢慢说", () => undefined, [], { threadId: thread.id, cwd: process.cwd(), model: "loop-test::test-model", permissionMode: "full" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(agent.interrupt(thread.id), true);
    await assert.rejects(run);
    globalThis.fetch = original;
    const stored = settings.get(`agent.loop.thread:${thread.id}`) as { turns: Array<{ status: string }> };
    assert.equal(stored.turns.at(-1)?.status, "interrupted");
});

test("模型请求失败时回合标记 failed 并发出 agent_error", async () => {
    const settings = memorySettings();
    const agent = new LoopAgent(settings, "http://127.0.0.1:1", "token");
    stubMcp(agent, []);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 401, text: async () => "invalid key" }) as unknown as Response) as typeof fetch;
    const thread = agent.startThread(process.cwd(), "loop-test::test-model");
    const errors: string[] = [];
    try {
        await assert.rejects(runTurn(agent, thread.id, (type, payload) => {
            if (type === "agent_error") errors.push(String((payload as { message?: string }).message || ""));
        }));
    } finally {
        globalThis.fetch = original;
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /401/);
    const stored = settings.get(`agent.loop.thread:${thread.id}`) as { turns: Array<{ status: string }> };
    assert.equal(stored.turns.at(-1)?.status, "failed");
});
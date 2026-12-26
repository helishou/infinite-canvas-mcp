import assert from "node:assert/strict";
import cp, { type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { HermesAcpClient, HERMES_ACP_PROMPT_WINDOW_MS } from "./hermes-client.js";
import { HermesAgent } from "./hermes-agent.js";

// 真实子进程 + JSON-RPC stdio；IPC 只用于观察请求、控制回包顺序。无需 Hermes、账号或网络。
const fakeAcp = String.raw`
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc:"2.0", ...frame }) + "\n");
let count = 0;
process.on("message", frames => { for (const frame of frames) send(frame); process.send("sent"); });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const request = JSON.parse(line);
    process.send(request);
    if (!request.method || request.id == null || request.method === "session/prompt") return;
    send({ id: request.id, result: request.method === "session/new" ? { sessionId: "session-" + (++count) } : {} });
});
`;
type Frame = Record<string, any>;
const windowMs = HERMES_ACP_PROMPT_WINDOW_MS;
const chunk = (sessionId: string, text: string) => ({ method: "session/update", params: {
    sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text } },
} });
const approval = (sessionId: string, id: string | number) => ({ id, method: "session/request_permission", params: {
    sessionId, options: [{ kind: "reject_once", optionId: "no" }, { kind: "allow_once", optionId: "yes" }],
} });

function fixture(t: TestContext) {
    const home = mkdtempSync(path.join(tmpdir(), "canvas-acp-"));
    mkdirSync(path.join(home, "profiles", "infinite-canvas"), { recursive: true });
    const previous = { HERMES_HOME: process.env.HERMES_HOME, HERMES_ACP_COMMAND: process.env.HERMES_ACP_COMMAND };
    process.env.HERMES_HOME = home;
    process.env.HERMES_ACP_COMMAND = "test-fixture-only";
    const frames: Frame[] = [], events: Frame[] = [];
    const bus = new EventEmitter();
    const emit = (name: string, payload: unknown) => {
        events.push({ name, ...payload as Frame });
        bus.emit(name, payload);
    };
    let child!: ChildProcess;
    let acks = 0;
    const spawn = cp.spawn;
    const stub = t.mock.method(cp, "spawn", (command: string) => {
        assert.equal(command, "test-fixture-only");
        child = spawn(process.execPath, ["-e", fakeAcp], { stdio: ["pipe", "pipe", "pipe", "ipc"] });
        child.on("message", (frame: Frame) => { if (typeof frame === "object") frames.push(frame); else acks++; });
        return child;
    });
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10 });
    t.after(() => {
        child?.kill();
        stub.mock.restore();
        syncBuiltinESMExports();
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true });
    });
    const waitFor = async (predicate: (frame: Frame) => boolean) => {
        let frame;
        while (!(frame = frames.find(predicate))) await once(child, "message");
        return frame;
    };
    const prompt = (text: string) => waitFor(frame => frame.method === "session/prompt" && frame.params.prompt[0].text.endsWith(text));
    const send = async (...messages: Frame[]) => {
        const sent = acks;
        child.send(messages);
        while (acks === sent) await once(child, "message");
    };
    const start = async () => {
        const client = await HermesAcpClient.start(emit, () => "request", () => {});
        const push = async (...messages: Frame[]) => {
            await send(...messages);
            await client.listSessions(); // stdio 屏障：本批帧已被客户端读完
            await send(); // IPC 屏障：已采集所有请求记录
        };
        return { client, push };
    };
    const nextEvent = (name: string) => once(bus, name).then(([payload]) => payload as Frame);
    return { start, send, frames, events, emit, prompt, waitFor, nextEvent, exit: () => child.kill() };
}

test("同会话长流可跨过原超时点；没有进展或只有用量心跳的会话独立超时", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const active = client.prompt("A", "active");
    const silent = assert.rejects(client.prompt("B", "silent"), /Hermes ACP 请求超时：session\/prompt/);
    const { id } = await f.prompt("active");
    await f.prompt("silent");
    t.mock.timers.tick(windowMs - 1);
    await push(chunk("A", "上半段"), { method: "session/update", params: { sessionId: "B", update: { sessionUpdate: "usage_update", used: 10 } } });
    t.mock.timers.tick(2);
    await silent;
    await push(chunk("A", "下半段"), { id, result: { stopReason: "end_turn", usage: { outputTokens: 42 } } });
    const result = await active;
    assert.equal(result.text, "上半段下半段");
    assert.equal(result.usage?.output_tokens, 42);
    assert.deepEqual(f.frames.filter(x => x.method === "session/cancel").map(x => x.params.sessionId), ["B"]);
});

test("超时取消审批并隔离迟到帧，只在原 RPC 终态后允许同会话继续", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const failed = assert.rejects(client.prompt("A", "first", [], "hermes-canvas", "turn-1"), /超时：session\/prompt.*审批/);
    const first = await f.prompt("first");
    await push(chunk("A", "残片"), approval("A", "approve-1"));
    const request = f.events.find(x => x.name === "codex_approval");
    assert.equal(request?.threadId, "hermes-canvas");
    assert.equal(request?.turnId, "turn-1");
    t.mock.timers.tick(windowMs);
    await failed;
    await push(chunk("A", "迟到"), approval("A", 123), { id: first.id + 99, result: { stopReason: "cancelled" } });
    await assert.rejects(client.prompt("A", "too-early"), /尚未返回终态/);
    assert.equal(client.resolveApproval(request!.requestId, "accept"), false);
    assert.equal(f.events.filter(x => x.name === "codex_approval_resolved" && x.decision === "cancel").length, 1);
    assert.equal(f.events.some(x => x.type === "item.completed" || x.item?.delta === "迟到"), false);
    assert.deepEqual(f.frames.filter(x => !x.method).map(x => [x.id, x.result.outcome.outcome]), [["approve-1", "cancelled"], [123, "cancelled"]]);
    await push({ id: first.id, result: { stopReason: "cancelled" } });
    const next = client.prompt("A", "next");
    const current = await f.prompt("next");
    await push(chunk("A", "新消息"), { id: current.id, result: { stopReason: "end_turn" } });
    assert.equal((await next).text, "新消息");
    assert.equal(f.frames.filter(x => x.method === "session/prompt").length, 2);
});

test("拒绝覆盖同会话的在途回合；持续有进展仍有总时限", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const failed = assert.rejects(client.prompt("A", "long"), /超时：session\/prompt.*总时限/);
    await f.prompt("long");
    await assert.rejects(client.prompt("A", "overlap"), /运行中/);
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(windowMs / 2);
        await push(chunk("A", "进展"));
    }
    t.mock.timers.tick(windowMs / 2);
    await failed;
    await push();
    assert.equal(f.frames.filter(x => x.method === "session/cancel").length, 1);
});

test("主动取消只清理本会话审批，不把 -32603 或残片当成功；另一会话可通过审批", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const a = client.prompt("A", "cancel");
    const b = client.prompt("B", "continue");
    const first = await f.prompt("cancel"), second = await f.prompt("continue");
    await push(chunk("A", "残片"), approval("A", 111), approval("B", "second"));
    await client.cancel("A");
    const approvals = f.events.filter(x => x.name === "codex_approval");
    assert.equal(client.resolveApproval(approvals[0].requestId, "accept"), false);
    assert.equal(client.resolveApproval(approvals[1].requestId, "accept"), true);
    const interrupted = assert.rejects(a, /取消|Internal error/);
    await push({ id: first.id, error: { code: -32603, message: "Internal error" } }, chunk("B", "继续"), { id: second.id, result: { stopReason: "end_turn" } });
    await interrupted;
    assert.equal((await b).text, "继续");
    assert.deepEqual(f.frames.filter(x => !x.method).map(x => x.result.outcome), [{ outcome: "cancelled" }, { outcome: "selected", optionId: "yes" }]);
});

test("恢复旧 Hermes 会话时，先切换本轮所选模型再发送", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const db = new Map<string, unknown>([["ai.config", { channels: [{ id: "fixture", kind: "hermes", models: [{ name: "old" }, { name: "new" }] }] }]]);
    const agent = new HermesAgent({ get: key => db.get(key), set: (key, value) => db.set(key, structuredClone(value)) }, "http://127.0.0.1:1", "fake");
    const { id } = agent.startThread(process.cwd(), "fixture::old");
    (db.get("agent.hermes.thread:" + id) as Frame).sessionId = "saved-session";
    await agent.warm();

    const turn = agent.run("换模型", f.emit, [], { threadId: id, model: "fixture::new" });
    const request = await f.prompt("换模型");
    const updates = f.frames.filter(frame => frame.method === "session/load" || frame.method === "session/set_model" || frame.method === "session/prompt");
    assert.deepEqual(updates.map(frame => frame.method), ["session/load", "session/set_model", "session/prompt"]);
    assert.deepEqual(updates[1].params, { sessionId: "saved-session", modelId: "new" });
    await f.send({ id: request.id, result: { stopReason: "end_turn" } });
    await turn;
});

test("导演历史保留原始提问、未完成文本和真实错误，读取进行中的会话不伪造中断", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const db = new Map<string, unknown>([["ai.config", { channels: [{ id: "test", kind: "hermes", models: [{ name: "fake" }] }] }]]);
    const agent = new HermesAgent({ get: key => db.get(key), set: (key, value) => db.set(key, structuredClone(value)) }, "http://127.0.0.1:1", "fake");
    const { id } = agent.startThread(process.cwd());
    await agent.warm();
    const failed = assert.rejects(agent.run("用户问题", f.emit, [], { threadId: id }), /超时：session\/prompt/);
    const { params } = await f.prompt("用户问题");
    assert.equal(agent.read(id).thread.status, "running");
    const pending = f.nextEvent("codex_approval");
    await f.send(chunk(params.sessionId, "半句"), approval(params.sessionId, "test-id"));
    const approvalEvent = await pending;
    assert.equal(await agent.resolveApproval(approvalEvent.requestId, "decline"), true);
    assert.equal(await agent.resolveApproval(approvalEvent.requestId, "accept"), false);
    t.mock.timers.tick(windowMs);
    await failed;
    const { messages, thread } = agent.read(id);
    assert.equal(thread.status, "failed");
    assert.deepEqual(messages.map(x => x.role), ["user", "assistant", "error"]);
    assert.ok(messages[0].turnId && messages.every(x => x.turnId === messages[0].turnId));
    assert.equal(messages[1].itemId, "reply");
    assert.equal(messages[1].text, "半句");
    assert.equal(messages[1].incomplete, true);
    await assert.rejects(agent.structured({ cwd: process.cwd(), threadId: id, turnId: messages[0].turnId, recoverOutput: true, prompt: "", schema: {}, onThread() {} }), /AGENT_RECOVERY_REQUIRED/);
    const stored = db.get("agent.hermes.thread:" + id) as Frame;
    stored.turns[0].display[0].turnId = "";
    stored.turns[0].display[0].id = id + "::synthetic:user";
    assert.equal(agent.read(id).messages[0].id, messages[0].id);
});

test("导演与静默任务共用连接不串审批、输出或回合；预取消不发送 prompt", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const db = new Map<string, unknown>([["ai.config", { channels: [{ id: "test", kind: "hermes", models: [{ name: "fake" }] }] }]]);
    const agent = new HermesAgent({ get: key => db.get(key), set: (key, value) => db.set(key, structuredClone(value)) }, "http://127.0.0.1:1", "fake");
    const director = agent.startThread(process.cwd()).id;
    const lifecycle: string[] = [];
    await agent.warm();
    const main = agent.run("主会话", type => lifecycle.push(type), [], { threadId: director, appEmit: f.emit });
    const first = await f.prompt("主会话");
    const opts = { cwd: process.cwd(), prompt: "静默", schema: { type: "object" }, onThread() {} };
    await assert.rejects(agent.structured({ ...opts, signal: AbortSignal.abort() }), { name: "AbortError" });
    const job = agent.structured({ ...opts, permissionMode: "full", textOnly: true });
    const second = await f.waitFor(frame => frame.method === "session/prompt" && frame.id !== first.id);
    const sessions = f.frames.filter(frame => frame.method === "session/new");
    assert.equal(sessions[0].params.mcpServers[0].name, "infinite-canvas");
    assert.deepEqual(sessions[1].params.mcpServers, []);
    const pending = f.nextEvent("codex_approval");
    await f.send(approval(first.params.sessionId, "main"), approval(second.params.sessionId, "job"),
        chunk(first.params.sessionId, "导演"), chunk(second.params.sessionId, '{"ok":true}'));
    const requested = await pending;
    assert.equal(requested.threadId, director);
    assert.equal(await agent.resolveApproval(requested.requestId, "decline"), true);
    assert.equal((await f.waitFor(x => x.id === "main")).result.outcome.optionId, "no");
    assert.equal((await f.waitFor(x => x.id === "job")).result.outcome.optionId, "yes");
    await f.send({ id: first.id, result: { stopReason: "end_turn" } });
    assert.equal((await main).text, "导演");
    await f.send({ id: second.id, result: { stopReason: "end_turn" } });
    const { threadId, output } = await job;
    assert.deepEqual(output, { ok: true });
    assert.deepEqual(agent.read(director).messages.map(row => row.text), ["主会话", "导演"]);
    assert.deepEqual(agent.read(threadId).messages.map(row => row.text), ['{"ok":true}']);
    assert.deepEqual(f.events.map(x => x.name), ["codex_approval", "codex_approval_resolved", "agent_done"]);
    assert.ok(lifecycle.every(type => type === "agent_event"));
    assert.equal(f.frames.filter(x => x.method === "session/prompt").length, 2);
});

test("自动批准只选 allow_once；终态后的同批审批不能获得许可", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const turn = client.prompt("A", "tools", [], undefined, undefined, undefined, "full");
    const request = await f.prompt("tools");
    const bad = (kind: string) => ({ id: kind, method: "session/request_permission", params: { sessionId: "A", options: [{ kind, optionId: "never" }] } });
    await push(bad("unknown"), bad("reject_once"), bad("allow_always"), approval("A", "ok"),
        { id: request.id, result: { stopReason: "end_turn" } }, approval("A", "late"));
    await turn;
    assert.deepEqual(f.frames.filter(x => !x.method).map(x => x.result.outcome), [
        { outcome: "cancelled" }, { outcome: "cancelled" }, { outcome: "cancelled" },
        { outcome: "selected", optionId: "yes" }, { outcome: "cancelled" },
    ]);
});

test("进程异常退出清理审批与定时器，原连接不再接受新提示", { timeout: 8000 }, async t => {
    const f = fixture(t);
    const { client, push } = await f.start();
    const failed = assert.rejects(client.prompt("A", "exit"), /Hermes ACP exited/);
    await f.prompt("exit");
    await push(approval("A", 765));
    f.exit();
    await failed;
    t.mock.timers.tick(2 * windowMs);
    assert.equal(client.resolveApproval(f.events.find(x => x.name === "codex_approval")!.requestId, "accept"), false);
    assert.equal(f.events.filter(x => x.name === "codex_approval_resolved").length, 1);
    await assert.rejects(client.prompt("A", "later"), /未连接/);
});

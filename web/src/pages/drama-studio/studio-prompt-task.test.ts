import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { waitForStudioPromptTask } from "./studio-prompt-task.js";

const id = "task/12";
const path = "/tasks/task%2F12";
function simulatedClock() {
    let now = 0;
    return { now: () => now, wait: async (ms: number) => { now += ms; } };
}

// Exercise the real API helpers. Every observed request must be a GET for the accepted task.
function transport(t: TestContext, replies: Array<Response | Error>) {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
        const url = new URL(input);
        url.searchParams.delete("token");
        calls.push(`${init.method} ${url.pathname}${url.search}`);
        const reply = replies.shift();
        if (!reply) throw new Error("unexpected request");
        if (reply instanceof Error) throw reply;
        return reply;
    });
    return calls;
}
const statusGet = `GET ${path}/status`;
const receiptGet = `GET ${path}?view=receipt`;
const task = (status: string, fields = {}) => Response.json({ ok: true, task: { id, status, ...fields } });
const httpError = (status: number, code?: string) => Response.json({ ok: false, code }, { status });

test("queued/running issue only scalar GETs; model text and writeback come from one original receipt", async t => {
    const writeback = { ok: true, revision: 8 };
    const calls = transport(t, [task("queued"), task("running"), task("succeeded"),
        task("succeeded", { result: { texts: [{ content: "完整提示词" }], studioPromptWriteback: writeback } })]);
    assert.deepEqual(await waitForStudioPromptTask(id, 180_000, simulatedClock()), { text: "完整提示词", writeback });
    assert.deepEqual(calls, [statusGet, statusGet, statusGet, receiptGet]);
});

test("transport loss resumes the same read phase; browser text and rejected writeback survive", async t => {
    const writeback = { ok: false, error: "本段制作稿已变化" };
    const calls = transport(t, [httpError(503), task("succeeded"), new TypeError("connection lost"),
        task("succeeded", { result: { texts: ["浏览器脚本原文"], studioPromptWriteback: writeback } })]);
    assert.deepEqual(await waitForStudioPromptTask(id, 180_000, simulatedClock()), { text: "浏览器脚本原文", writeback });
    assert.deepEqual(calls, [statusGet, statusGet, receiptGet, receiptGet]);
});

for (const status of ["failed", "cancelled"]) {
    test(`${status} reads the persisted terminal error without retrying the model`, async t => {
        const calls = transport(t, [task(status), task(status, { error: "模型端说明" })]);
        await assert.rejects(waitForStudioPromptTask(id, 180_000, simulatedClock()), /模型端说明/);
        assert.deepEqual(calls, [statusGet, receiptGet]);
    });
}

test("only an absent legacy status route falls back to receipts; no model resubmission or guessed writeback", async t => {
    const calls = transport(t, [httpError(404), task("running"), task("succeeded", { result: { texts: ["旧版结果"] } })]);
    assert.deepEqual(await waitForStudioPromptTask(id, 180_000, simulatedClock()), { text: "旧版结果", writeback: undefined });
    assert.deepEqual(calls, [statusGet, receiptGet, receiptGet]);
});

for (const [status, code] of [[401, "UNAUTHORIZED"], [404, "TASK_NOT_FOUND"]] as const) {
    test(`definitive ${code} is not a compatibility or writeback fallback`, async t => {
        const calls = transport(t, [httpError(status, code)]);
        await assert.rejects(waitForStudioPromptTask(id, 180_000, simulatedClock()), new RegExp(`HTTP ${status}`));
        assert.deepEqual(calls, [statusGet]);
    });
}

test("a different task's receipt cannot write its prompt into the accepted task", async t => {
    const calls = transport(t, [task("succeeded"), task("succeeded", { id: "another", result: { texts: ["别段"] } })]);
    await assert.rejects(waitForStudioPromptTask(id, 180_000, simulatedClock()), /任务编号不符/);
    assert.deepEqual(calls, [statusGet, receiptGet]);
});

test("a terminal status without a readable receipt stays unknown at the existing deadline", async t => {
    const clock = simulatedClock();
    const calls = transport(t, [task("succeeded"), httpError(502), httpError(503), httpError(504)]);
    await assert.rejects(waitForStudioPromptTask(id, 2000, clock), (error: Error) =>
        error.message.includes("无法确认撰写结果") && String(error.cause).includes("HTTP 504"));
    assert.equal(clock.now(), 2000);
    assert.deepEqual(calls, [statusGet, receiptGet, receiptGet, receiptGet]);
});

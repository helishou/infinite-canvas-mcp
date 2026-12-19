import assert from "node:assert/strict";
import test from "node:test";
import { waitForStudioPromptTask } from "./studio-prompt-task.js";

function simulatedClock() {
    let now = 0;
    return { now: () => now, wait: async (ms: number) => { now += ms; } };
}

test("a network interruption resumes the accepted task and returns its actual result", async () => {
    const ids: string[] = [];
    const result = await waitForStudioPromptTask(async (id) => {
        ids.push(id);
        if (ids.length === 1) return { task: { status: "running" } };
        if (ids.length === 2) throw Object.assign(new Error("Backend restarting"), { status: 503 });
        if (ids.length === 3) throw Object.assign(new Error("Connection lost"), { status: 0 });
        return { task: { status: "succeeded", result: { texts: [{ content: "完整提示词" }] } } };
    }, "task-12", 180_000, simulatedClock());
    assert.equal(result, "完整提示词");
    assert.deepEqual(ids, Array(4).fill("task-12"));
});

test("provider rejection and definitive status errors do not retry", async () => {
    let reads = 0;
    await assert.rejects(waitForStudioPromptTask(async () => {
        reads++;
        return { task: { status: "failed", error: "模型拒绝请求" } };
    }, "task-12", 180_000, simulatedClock()), /模型拒绝请求/);
    assert.equal(reads, 1);
    await assert.rejects(waitForStudioPromptTask(async () => {
        reads++;
        throw Object.assign(new Error("HTTP 401"), { status: 401 });
    }, "task-12", 180_000, simulatedClock()), /401/);
    assert.equal(reads, 2);
});

test("persistent connection loss reports an unknown outcome within the existing deadline", async () => {
    const clock = simulatedClock();
    const error = Object.assign(new Error("offline"), { status: 0 });
    await assert.rejects(waitForStudioPromptTask(async () => { throw error; }, "task-12", 2000, clock),
        (result: Error) => result.cause === error && result.message.includes("无法确认撰写结果"));
    assert.equal(clock.now(), 2000);
});

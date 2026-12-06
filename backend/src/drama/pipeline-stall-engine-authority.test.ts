import assert from "node:assert/strict";
import test from "node:test";
import { stallWatchdogDecision } from "./pipeline.js";

const MIN = 60_000;

test("任务仍在跑：延长等待，不判卡死（失败判定交给引擎）", () => {
    const decision = stallWatchdogDecision({ taskState: "running", deadlineMs: 20 * MIN, stallMs: 20 * MIN });
    assert.equal(decision.action, "extend");
    assert.match(decision.reason, /仍在 running/);
});

test("任务已终态但作业没收尾：立即判卡住并说明真实状态", () => {
    const decision = stallWatchdogDecision({ taskState: "failed", deadlineMs: 20 * MIN, stallMs: 20 * MIN });
    assert.equal(decision.action, "fail");
    assert.match(decision.reason, /已是 failed/);
});

test("没有可核对的 canvas 任务：按超时失败兜底", () => {
    assert.equal(stallWatchdogDecision({ taskState: "", deadlineMs: 20 * MIN, stallMs: 20 * MIN }).action, "fail");
});

test("延长有上限：连续 3 档后即使任务还 running 也收口", () => {
    assert.equal(stallWatchdogDecision({ taskState: "running", deadlineMs: 60 * MIN, stallMs: 20 * MIN }).action, "extend");
    assert.equal(stallWatchdogDecision({ taskState: "running", deadlineMs: 80 * MIN, stallMs: 20 * MIN }).action, "fail");
});

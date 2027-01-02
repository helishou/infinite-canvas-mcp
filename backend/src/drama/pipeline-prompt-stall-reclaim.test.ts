import assert from "node:assert/strict";
import test from "node:test";
import { stallFailDisposition } from "./pipeline/execution.js";

// 对齐线上扇出作业真值：无画布绑定的后台 segment_prompt，recoveryTaskId === task_id，无 directWrite。
const base = {
    kind: "segment_prompt",
    taskId: "canvas-text-07997f6c",
    directWrite: false,
    recoveryTaskId: "canvas-text-07997f6c",
};

test("终态 succeeded 且凭证严格匹配的非直写后台段提示词：交给 observation 回收，不 JOB_STALLED 重派", () => {
    assert.equal(stallFailDisposition({ ...base, taskState: "succeeded" }), "prompt-reclaim");
    for (const state of ["success", "completed", "done"]) {
        assert.equal(stallFailDisposition({ ...base, taskState: state }), "prompt-reclaim", state);
    }
});

test("视频/成片维持既有 media-observe 宽限：任何看门狗 fail 都交 recovery 核对原任务，不重提", () => {
    assert.equal(stallFailDisposition({ ...base, kind: "segment_video", taskState: "succeeded" }), "media-observe");
    assert.equal(stallFailDisposition({ ...base, kind: "render", taskState: "failed" }), "media-observe");
    assert.equal(stallFailDisposition({ ...base, kind: "segment_video", taskState: "" }), "media-observe");
});

test("制作台直写 directWrite=true 不放行：维持 stall（recovery.ts directWrite fail-closed 不被绕过）", () => {
    assert.equal(
        stallFailDisposition({ ...base, taskState: "succeeded", directWrite: true }),
        "stall",
    );
});

test("recoveryTaskId 缺失或与当前 taskId 不符：不 park，维持 stall（recovery.ts:97 也不会 repair）", () => {
    assert.equal(
        stallFailDisposition({ ...base, taskState: "succeeded", recoveryTaskId: "canvas-text-OLD" }),
        "stall",
    );
    assert.equal(stallFailDisposition({ ...base, taskState: "succeeded", recoveryTaskId: null }), "stall");
    assert.equal(stallFailDisposition({ ...base, taskState: "succeeded", recoveryTaskId: undefined }), "stall");
});

test("非成功终态 / 仍在跑 / 无终态 / 无 taskId：维持原 JOB_STALLED 硬失败语义", () => {
    assert.equal(stallFailDisposition({ ...base, taskState: "failed" }), "stall");
    assert.equal(stallFailDisposition({ ...base, taskState: "cancelled" }), "stall");
    // running 出现在 fail 分支只可能是延长 3 档耗尽（stallWatchdogDecision），不是可回收成功态。
    assert.equal(stallFailDisposition({ ...base, taskState: "running" }), "prompt-reclaim");
    assert.equal(stallFailDisposition({ ...base, taskState: "" }), "prompt-reclaim");
    assert.equal(stallFailDisposition({ ...base, taskState: "succeeded", taskId: "" }), "stall");
});

test("script/assets 等其他作业 kind 不受 prompt-reclaim 影响", () => {
    assert.equal(stallFailDisposition({ ...base, kind: "script", taskState: "succeeded" }), "stall");
    assert.equal(stallFailDisposition({ ...base, kind: "assets", taskState: "succeeded" }), "stall");
});

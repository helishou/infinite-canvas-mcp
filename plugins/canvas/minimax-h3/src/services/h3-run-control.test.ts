import assert from "node:assert/strict";
import test from "node:test";

import { cancelActiveH3Task, resetAndRunH3Task } from "./h3-run-control";

// The host rejects HTTP 409. Only a status read after that rejection can establish
// whether the parent finished, still runs, or now requires user confirmation.
function conflict(status: string) {
    return async () => { throw new Error(`任务状态 ${status} 不可取消`); };
}

test("旧 Clip 仍显示 loading 但父任务已 failed 时，取消被拒后只重新生成一次", async () => {
    const calls: string[] = [];
    await resetAndRunH3Task("parent", async (id) => {
        calls.push(`read:${id}`); return { status: "failed" };
    }, async (id) => {
        calls.push(`cancel:${id}`); throw new Error("任务状态 failed 不可取消");
    }, () => { calls.push("restart"); });
    assert.deepEqual(calls, ["cancel:parent", "read:parent", "restart"]);
});

test("活动父任务取消成功后再重新生成，不额外读取状态", async () => {
    const calls: string[] = [];
    await resetAndRunH3Task("parent", async () => assert.fail("成功时不应回读"), async (id) => {
        await Promise.resolve();
        calls.push("cancel");
        return { id, status: "cancelled" };
    }, () => { calls.push("restart"); });
    assert.deepEqual(calls, ["cancel", "restart"]);
});

for (const status of ["failed", "succeeded", "cancelled"]) {
    test(`独立取消与终态 ${status} 竞态时只回读一次，不报告取消成功`, async () => {
        const reads: string[] = [];
        assert.equal(await cancelActiveH3Task("parent", async (id) => {
            reads.push(id); return { status };
        }, conflict(status)), false);
        assert.deepEqual(reads, ["parent"]);
    });
}

for (const status of ["queued", "running"]) {
    test(`取消冲突后父任务仍为 ${status} 时不能报告成功或提交第二个任务`, async () => {
        const failure = new Error("取消失败");
        const cancel = async () => { throw failure; };
        const read = async () => ({ status });
        let restarted = 0;
        await assert.rejects(cancelActiveH3Task("parent", read, cancel), (error) => error === failure);
        await assert.rejects(resetAndRunH3Task("parent", read, cancel, () => { restarted += 1; }), (error) => error === failure);
        assert.equal(restarted, 0);
    });
}

test("取消后无法回读时保留原错误，不重复提交", async () => {
    const failure = new Error("取消失败");
    let restarted = 0;
    await assert.rejects(resetAndRunH3Task("parent", async () => { throw new Error("回读失败"); },
        async () => { throw failure; }, () => { restarted += 1; }), (error) => error === failure);
    assert.equal(restarted, 0);
});

test("待确认任务不能通过重置绕过确认", async () => {
    let restarted = 0;
    await assert.rejects(resetAndRunH3Task("parent", async () => ({ status: "awaiting_confirmation" }),
        conflict("awaiting_confirmation"), () => { restarted += 1; }), /待确认/);
    assert.equal(restarted, 0);
});

test("独立取消只取消指定父任务，成功时不回读", async () => {
    const calls: string[] = [];
    assert.equal(await cancelActiveH3Task("selected-parent", async () => assert.fail("成功时不应回读"), async (id) => {
        calls.push(`cancel:${id}`); return { id, status: "cancelled" };
    }), true);
    assert.deepEqual(calls, ["cancel:selected-parent"]);
});

test("legacy 200 with a running receipt never starts another generation", async () => {
    let reads = 0;
    await assert.rejects(resetAndRunH3Task("a", async () => { reads++; return { status: "running" }; },
        async () => ({ id: "a", status: "running" }), () => assert.fail("duplicate run")), /尚未停止/);
    assert.equal(reads, 1);
});

test("scope changes and foreign receipts cannot unlock a retry", async () => {
    const changed = Object.assign(new Error("changed"), { details: { code: "TASK_BINDING_CHANGED" } });
    for (const cancel of [async () => { throw changed; }, async () => ({ id: "another", status: "cancelled" })]) {
        await assert.rejects(resetAndRunH3Task("a", async () => assert.fail("wrong task"), cancel, () => assert.fail("duplicate run")));
    }
});

test("Backend receipt for a released orphan is distinct from a cancelled task", async () => {
    assert.equal(await cancelActiveH3Task("gone", async () => assert.fail("unnecessary read"),
        async () => ({ id: "gone", status: "binding_released" })), "binding_released");
});

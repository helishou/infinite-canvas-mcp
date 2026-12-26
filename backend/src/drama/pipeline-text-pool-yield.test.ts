import assert from "node:assert/strict";
import { test } from "node:test";

import { DramaPipeline } from "./pipeline.js";

/**
 * 回归锁：text 池让出/还槽死锁。
 * yieldTextPoolWhile 让出槽位后在 finally 还槽等待；refreshPipelineOccupancy 每 tick
 * 从 DB 重建计数，等任务期间作业行仍 running 占槽。不扣让出计数时 -1 每 tick 被抹回，
 * concurrency=1 下 finally 的 `1 >= 1` 恒真，睡死循环，任务成功后的写回永远跑不到。
 */
const occupant = { drama_id: "d1", kind: "canvas-text", label: "第 1 集 · 改编拆镜", episode_id: "", started_at: new Date().toISOString() };

function stubStore(occupants: Array<Record<string, unknown>>) {
    return {
        all: () => [],
        running: () => [],
        listJobs: () => [],
        pendingRetries: () => [],
        approvalTargets: () => [],
        runningOccupants: () => occupants,
        log: () => undefined,
    } as any;
}

test("concurrency=1 下让出 text 槽位后还槽不死锁，occupancy 重建不抹掉让出", async () => {
    const pipeline = new DramaPipeline({ store: stubStore([occupant]), token: "t", poolLimit: 1, globalLimit: 4 }) as any;
    pipeline.refreshPipelineOccupancy();
    assert.equal(pipeline.poolRunning.text, 1, "DB 在跑作业应计入 text 池");

    const outcome = await Promise.race([
        pipeline.yieldTextPoolWhile("d1", async () => {
            // 等待期间模拟若干次 tick 的 occupancy 重建（作业行始终 running 占槽）。
            pipeline.refreshPipelineOccupancy();
            assert.equal(pipeline.poolRunning.text, 0, "让出中的槽位不应计入池占用");
            await new Promise((resolve) => setTimeout(resolve, 400));
            pipeline.refreshPipelineOccupancy();
            return "ok";
        }),
        new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 3000)),
    ]);
    assert.equal(outcome, "ok", "还槽等待不得死锁");
    assert.equal(pipeline.poolRunning.text, 1, "还槽后计数回到 DB 真值");
    assert.equal(pipeline.yieldedTextSlots, 0);
});

test("无持有槽位时让出直通，不制造负计数", async () => {
    const pipeline = new DramaPipeline({ store: stubStore([]), token: "t", poolLimit: 1, globalLimit: 4 }) as any;
    const outcome = await pipeline.yieldTextPoolWhile("d1", async () => "pass");
    assert.equal(outcome, "pass");
    assert.equal(pipeline.yieldedTextSlots, 0);
    assert.equal(pipeline.poolRunning.text, 0);
});
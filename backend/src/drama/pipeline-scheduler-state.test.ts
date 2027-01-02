/** 调度真值从 DB 重建：并发计数/退避重启后不丢，不多实例各自从 0 超发。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-sched-state-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    return { dir, file, store, pipeline, close: () => { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const enqueueRunning = (store: PipelineStore, id: string, kind: string, status: string) => {
    store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind, stage: kind, dedupeKey: `k-${id}` });
    if (status === "running") store.markRunning(store.claimById(id)!.id, `task-${id}`);
};

test("runningCounts 从 DB 统计跨剧目 running 作业，按 kind 分组", () => {
    const f = fixture();
    try {
        enqueueRunning(f.store, "j1", "script", "running");
        enqueueRunning(f.store, "j2", "segment_prompt", "running");
        enqueueRunning(f.store, "j3", "script", "queued");
        const counts = f.store.runningCounts();
        assert.equal(counts.find(row => row.kind === "script")?.count, 1);
        assert.equal(counts.find(row => row.kind === "segment_prompt")?.count, 1);
        assert.equal(counts.find(row => row.kind === "script")?.count, 1, "queued 不计入 running");
    } finally { f.close(); }
});

test("账号级 ActiveTaskLimit：注入的真实在途数参与派发闸门（含画布任务）", async () => {
    const f = fixture();
    let external = 0;
    const p = new DramaPipeline({ store: f.store, token: "t", baseUrl: "http://127.0.0.1:9", countActiveTasks: () => external });
    try {
        f.store.enqueue({ id: "j", dramaId: "d1", episodeId: "ep1", kind: "script", stage: "script", dedupeKey: "k" });
        const row = f.store.get("d1")!;
        external = 99; // 账号里已有 99 个在途任务
        await (p as any).rebuildRuntimeState();
        assert.equal((p as any).effectiveActive(), 99);
        // dispatch 在账号满载时不应领取
        (p as any).dispatch(row);
        assert.equal(f.store.job("j")?.status, "queued");

        external = 0;
        await (p as any).rebuildRuntimeState();
        assert.equal((p as any).effectiveActive(), 0);
        assert.equal((p as any).jobAllowed(row, f.store.job("j")!, new Set(), new Set()), true);
    } finally { p.stop(); f.close(); }
});

test("rebuildRuntimeState 从 DB 重建池计数与退避（模拟重启后新实例）", () => {
    const f = fixture();
    try {
        enqueueRunning(f.store, "j1", "script", "running");
        enqueueRunning(f.store, "j2", "segment_video", "running");
        enqueueRunning(f.store, "j3", "video", "queued");
        f.store.enqueue({ id: "j4", dramaId: "d1", episodeId: "ep1", kind: "assets", stage: "assets", dedupeKey: "k-j4" });
        const after = Date.now() + 60_000;
        f.store.setRetryAfter("j3", after);

        // 新实例（内存全空）从同一 DB 重建
        const fresh = new DramaPipeline({ store: f.store, token: "t", baseUrl: "http://127.0.0.1:9" });
        (fresh as any).rebuildRuntimeState();
        assert.equal((fresh as any).poolRunning.text, 1, "script 占 text 池");
        assert.equal((fresh as any).poolRunning.video, 1, "segment_video 占 video 池");
        const owners = (fresh as any).poolOwners.text as Array<Record<string, unknown>>;
        assert.equal(owners.length, 1, "占用者明细与计数同源");
        assert.equal(owners[0].kind, "script");
        assert.equal(owners[0].dramaId, "d1");
        assert.equal((fresh as any).active, 2);
        assert.equal((fresh as any).retryAt.get("j3"), after, "退避时间从 DB 恢复");
        fresh.stop();
    } finally { f.close(); }
});

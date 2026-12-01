/**
 * P1 调度恢复/租约测试（临时 SQLite + 本地 HTTP stub，不触发真实生成）：
 * - 行级租约：同 drama 只有一个实例拿到；过期可接管；token 不匹配不释放别人的。
 * - 付费结果回收：非段视频作业 task 已 succeeded 且有凭证 → 直接收敛，不再重跑。
 * - 取消：只取消排队作业；已派发作业不写假 canceled。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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

const DRAMA = "drama-recovery-lease";

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-recovery-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA busy_timeout = 5000;");
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: DRAMA, status: "running", reviewMode: "auto", mediaMode: "auto" });
    return { dir, file, store, raw, pipeline, close: () => { pipeline.stop(); raw.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("行级租约：单实例持有、过期接管、token 不匹配不释放", () => {
    const f = fixture();
    try {
        const a = f.store.tryAcquireLease(DRAMA, "proc-A", 60_000);
        assert.ok(a, "A 应拿到租约");
        assert.equal(f.store.tryAcquireLease(DRAMA, "proc-B", 60_000), null, "B 在 TTL 内拿不到");
        const row = f.store.get(DRAMA)!;
        assert.equal(row.lease_owner, "proc-A");

        // B 用自己的 token 释放不应影响 A
        f.store.releaseLease(DRAMA, "proc-B", "b-token");
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-A");

        // 过期后 B 可接管（模拟崩溃后 TTL 自然到期）
        f.raw.prepare("UPDATE drama_pipelines SET lease_until=? WHERE drama_id=?").run(new Date(Date.now() - 1000).toISOString(), DRAMA);
        const b = f.store.tryAcquireLease(DRAMA, "proc-B", 60_000);
        assert.ok(b, "租约过期后 B 可接管");
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-B");

        // A 用旧 token 释放不应影响 B
        f.store.releaseLease(DRAMA, "proc-A", a!);
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-B");
        f.store.releaseLease(DRAMA, "proc-B", b!);
        assert.equal(f.store.get(DRAMA)!.lease_owner, null);
    } finally { f.close(); }
});

test("付费结果回收：script 作业 task 成功且有凭证 → 直接收敛，不重复调用", async () => {
    const f = fixture();
    let taskCalls = 0;
    const server = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === `/tasks/t-script`) {
            taskCalls += 1;
            res.end(JSON.stringify({ ok: true, task: { status: "succeeded", result_json: "{}" } }));
            return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const p = new DramaPipeline({ store: f.store, token: "t", baseUrl: `http://127.0.0.1:${port}` });
    f.pipeline.stop();
    try {
        f.store.enqueue({ id: "j-script", dramaId: DRAMA, episodeId: "ep1", kind: "script", stage: "script", dedupeKey: "ks", payload: { episodeNumber: 1 } });
        const job = f.store.claimById("j-script")!;
        f.store.markRunning(job.id, "t-script");
        assert.equal(String(f.store.jobPayload(f.store.job(job.id)!).recoveryTaskId || ""), "t-script", "markRunning 应落恢复凭证");

        await (p as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.job("j-script")!.status, "succeeded", "task 成功且凭证匹配 → 直接收敛");
        assert.equal(taskCalls, 1);
        assert.ok((f.store.logs(DRAMA, 10) as Array<Record<string, any>>).some(row => String(row.message).includes("付费结果回收")));
    } finally { p.stop(); await new Promise<void>(resolve => server.close(() => resolve())); f.close(); }
});

test("任务终态即时唤醒：按 taskId 反查剧目并清掉节流，无关任务不唤醒", () => {
    const f = fixture();
    try {
        f.store.enqueue({ id: "j", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "k" });
        f.store.markRunning(f.store.claimById("j")!.id, "task-wake");
        // 先让内存节流生效，模拟刚 tick 完
        (f.pipeline as any).leases.set(DRAMA, Date.now());
        assert.equal(f.pipeline.wakeForTask("task-wake"), true);
        assert.equal((f.pipeline as any).leases.has(DRAMA), false, "唤醒应清掉该剧目的节流");
        assert.equal(f.pipeline.wakeForTask("unrelated-task"), false);
    } finally { f.close(); }
});

test("取消：排队作业可取消；已派发作业不写假 canceled", () => {
    const f = fixture();
    try {
        f.store.enqueue({ id: "j-q", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "kq" });
        f.store.enqueue({ id: "j-r", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "kr" });
        f.store.markRunning(f.store.claimById("j-r")!.id, "t-r");

        const q = f.pipeline.cancelJobManually(DRAMA, "j-q");
        assert.equal(q.canceled, true);
        assert.equal(f.store.job("j-q")!.status, "canceled");

        const r = f.pipeline.cancelJobManually(DRAMA, "j-r");
        assert.equal(r.canceled, false);
        assert.equal(f.store.job("j-r")!.status, "running", "已派发作业状态不能被流水线改成 canceled");
    } finally { f.close(); }
});

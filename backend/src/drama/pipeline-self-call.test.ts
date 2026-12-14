/**
 * 自调用幂等恢复：GET 与带 operationId 的写在短暂失败时用同一请求体重试；
 * 未带 ID 的写在结果未知时不重放，明确报错。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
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

async function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-self-call-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const calls: Array<{ method: string; url: string; body: string }> = [];
    let getFails = 2, writeFails = 2, taskStatus = "cancelled";
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
            const url = String(req.url || "");
            const body = Buffer.concat(chunks).toString("utf8");
            calls.push({ method: String(req.method), url, body });
            res.setHeader("Content-Type", "application/json");
            if (url === "/flaky-get" && getFails-- > 0) { res.statusCode = 503; return void res.end(JSON.stringify({ ok: false, error: "BACKEND_RELOADING" })); }
            if (url === "/flaky-write" && writeFails-- > 0) { res.statusCode = 503; return void res.end(JSON.stringify({ ok: false, error: "BACKEND_RELOADING" })); }
            if (url === "/always-fail") { res.statusCode = 503; return void res.end(JSON.stringify({ ok: false, error: "BACKEND_RELOADING" })); }
            if (url === "/tasks/t-1") return void res.end(JSON.stringify({ ok: true, task: { id: "t-1", status: taskStatus } }));
            res.end(JSON.stringify({ ok: true, echo: body ? JSON.parse(body) : null }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl });
    return {
        pipeline, store, calls, setTaskStatus: (s: string) => { taskStatus = s; },
        close: async () => { pipeline.stop(); await new Promise<void>((r) => setTimeout(r, 100)); await new Promise<void>((r) => server.close(() => r())); store.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

test("GET 短暂 503 用同一路径重试直到成功", async () => {
    const f = await fixture();
    try {
        const res = await (f.pipeline as any).request("GET", "/flaky-get");
        assert.equal(res.ok, true);
        assert.equal(f.calls.filter(c => c.url === "/flaky-get").length, 3);
    } finally { await f.close(); }
});

test("带 operationId 的写在短暂失败时用同一请求体重试", async () => {
    const f = await fixture();
    try {
        await (f.pipeline as any).request("POST", "/flaky-write", { operationId: "op-1", value: "x" });
        const writes = f.calls.filter(c => c.url === "/flaky-write");
        assert.equal(writes.length, 3);
        assert.ok(writes.every(w => w.body === JSON.stringify({ operationId: "op-1", value: "x" })), "重试用同一 operationId 与请求体");
    } finally { await f.close(); }
});

test("等待外部 LLM 任务期间让出 text 槽位，结束后按上限取回", async () => {
    const f = await fixture();
    try {
        const p = f.pipeline as any;
        p.poolRunning.text = 1;
        const pending = p.yieldTextPoolWhile("d", async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return 42;
        });
        assert.equal(p.poolRunning.text, 0, "等待期间槽位让出给其它作业");
        assert.equal(await pending, 42);
        assert.equal(p.poolRunning.text, 1, "等待结束后重新取回槽位");
    } finally { await f.close(); }
});

test("running 作业按 task_id 终态对账收敛，不再等 90 分钟 TTL", async () => {
    const f = await fixture();
    try {
        const store = f.store, p = f.pipeline as any;
        store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
        store.enqueue({ id: "j1", dramaId: "d1", episodeId: "ep", kind: "script", stage: "script", priority: 4, dedupeKey: "d1:ep:script" });
        const claimed = store.claimById("j1")!;
        assert.ok(claimed);
        store.markRunning("j1", "t-1");
        // 没有本地 runToken：模拟进程重载后只留 DB 状态
        await p.reconcileRunningJobs("d1");
        assert.equal(store.job("j1")?.status, "queued", "已取消的 task 让作业退回重试");
        assert.equal(store.job("j1")?.task_id, null, "退回重试时清掉旧任务号");
    } finally { await f.close(); }
});

test("未带 operationId 的写失败时不重放，报结果未知", async () => {
    const f = await fixture();
    try {
        await assert.rejects(() => (f.pipeline as any).request("POST", "/always-fail", { value: "x" }), /SELF_CALL_OUTCOME_UNKNOWN/);
        assert.equal(f.calls.filter(c => c.url === "/always-fail").length, 1, "绝不重放无 ID 的写");
    } finally { await f.close(); }
});

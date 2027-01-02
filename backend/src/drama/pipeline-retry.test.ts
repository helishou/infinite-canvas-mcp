/**
 * C3 失败重试分级单测：按 kind 分级统计 + render 合成成功仅写回失败时复用恢复点。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// 双 runner：vitest 验收与项目 node:test runner 共用同一份用例。
type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { registerDramaPipelineRoutes } from "../server/drama-pipeline-routes.js";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-retry-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.close();
    return { dir, file };
}

function enqueue(store: PipelineStore, id: string, kind: string) {
    store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind, stage: kind, dedupeKey: id, payload: { episodeId: "ep1", episodeNumber: 1 } });
    store.job(id);
}

test("retryFailed 按 kind 分级统计，requeued 仍为总数（前端兼容）", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            for (const [id, kind] of [["j1", "script"], ["j2", "prompts"], ["j3", "video"], ["j4", "render"]] as const) {
                enqueue(store, id, kind);
                store.fail(id, "boom");
            }
            const r = p.retryFailed("d1");
            assert.equal(r.requeued, 4);
            assert.equal(r.skippedByLimit, 0);
            assert.deepEqual(r.byKind, { script: 1, prompts: 1, video: 1, render: 1 });
            assert.equal(r.replayedRender, 0, "无恢复点时不算复用");
            assert.equal(store.listJobs("d1", ["queued"]).length, 4, "全部重新入队");
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("render 有合成恢复点时 replayedRender 计数，重放无需二次合成", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "jr", "render");
            store.setJobRecovery("jr", { renderRecoveryStorageKey: "final/x.mp4", renderRecoveryTaskId: "task-1" });
            store.fail("jr", "写回制作稿失败");

            const r = p.retryFailed("d1");
            assert.equal(r.replayedRender, 1);
            assert.equal(r.byKind.render, 1);
            // 恢复点仍在 payload（重放 runRender 会直接复用）
            assert.equal(store.jobPayload(store.job("jr")!).renderRecoveryStorageKey, "final/x.mp4");
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("setJobRecovery 幂等合并，不覆盖其它 payload 字段", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        try {
            enqueue(store, "j1", "render");
            store.setJobRecovery("j1", { renderRecoveryStorageKey: "k", renderRecoveryTaskId: "task-9" });
            const payload = store.jobPayload(store.job("j1")!);
            assert.equal(payload.renderRecoveryStorageKey, "k");
            assert.equal(payload.renderRecoveryTaskId, "task-9");
            assert.equal(payload.episodeId, "ep1", "已有 payload 字段不被清掉");
        } finally { store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("retryFailed 熔断：attempt 已达硬上限的作业保留 failed，正常作业重置 attempt", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            // 超额作业：反复 requeue→start→fail 累加 attempt 到 6（模拟历史反复重试）
            enqueue(store, "j_over", "script");
            for (let i = 0; i < 6; i += 1) {
                store.requeue("j_over");
                store.claimById("j_over");
                store.fail("j_over", "反复失败");
            }
            assert.equal(store.job("j_over")!.attempt, 6);
            // 正常作业
            enqueue(store, "j_ok", "video");
            store.fail("j_ok", "偶发失败");

            const r = p.retryFailed("d1");
            assert.equal(r.requeued, 1, "只重排正常作业");
            assert.equal(r.skippedByLimit, 1, "超额作业计入熔断跳过数，供前端说明为何没重排");
            assert.equal(store.job("j_over")!.status, "failed", "超额作业保持 failed 终态");
            assert.equal(store.job("j_ok")!.status, "queued", "正常作业重新入队");
            assert.equal(store.job("j_ok")!.attempt, 0, "重排时 attempt 重置，避免累加触发死锁");
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("人工重试熔断作业：重置 attempt 后重新入队，不受硬上限拦截", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "j_manual", "assets");
            store.failCircuit("j_manual", "ATTEMPT_LIMIT_EXCEEDED: assets/assets attempt=15 超过硬上限 6", 6);
            assert.equal(p.retryFailed("d1").requeued, 0, "自动重试仍跳过熔断作业");

            const result = p.retryJobManually("d1", "j_manual");
            assert.equal(result.ok, true);
            assert.equal(store.job("j_manual")!.status, "queued");
            assert.equal(store.job("j_manual")!.attempt, 0, "人工确认必须清零 attempt");
            assert.equal(store.job("j_manual")!.error, null);
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("人工重试拒绝非失败作业与跨剧目作业", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "j_queued", "script");
            assert.throws(() => p.retryJobManually("d1", "j_queued"), /只有失败的作业可以手动重试/);
            assert.throws(() => p.retryJobManually("other", "j_queued"), /不属于该剧本/);
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("人工取消单条作业：只终态化目标作业，同集其它作业不受影响", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "j_cancel", "script");
            enqueue(store, "j_keep", "assets");
            assert.equal(p.cancelJobManually("d1", "j_cancel").canceled, true);
            assert.equal(store.job("j_cancel")?.status, "canceled");
            assert.equal(store.job("j_keep")?.status, "queued");
            assert.equal(p.retryFailed("d1").requeued, 0, "取消的作业不会被失败重试捞起");
            assert.throws(() => p.cancelJobManually("other", "j_keep"), /不属于该剧本/);
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("failCircuit 熔断作业：attempt 顶到硬上限，retryFailed 不捞起", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "j_busy", "video");
            store.claimById("j_busy");
            // 资源占用熔断：顶到硬上限 6
            store.failCircuit("j_busy", "RESOURCE_BUSY_CIRCUIT: H3 Clip 正被任务 xxx 占用", 6);

            assert.equal(store.job("j_busy")!.status, "failed");
            assert.equal(store.job("j_busy")!.attempt, 6, "attempt 被顶到硬上限");
            assert.match(store.job("j_busy")!.error || "", /RESOURCE_BUSY_CIRCUIT/);

            const r = p.retryFailed("d1");
            assert.equal(r.requeued, 0, "熔断作业不被 retryFailed 捞起");
            assert.equal(r.skippedByLimit, 1, "熔断作业必须回报跳过数，不能只返回 0 让前端误报无可重试项");
            assert.equal(store.job("j_busy")!.status, "failed", "保持 failed 终态");
            const statusJobs = p.status("d1").jobs as Array<Record<string, unknown>>;
            assert.equal(statusJobs.find(j => j.id === "j_busy")?.retryExhausted, true, "status 投影应标出需人工介入的终态");
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("已作废孤儿失败：retryFailed 跳过计 skippedOrphan，单项人工重试明确拒绝", () => {
    const { dir, file } = fixture();
    try {
        const store = new PipelineStore(file);
        const p = new DramaPipeline({ store, token: "t" });
        try {
            store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
            enqueue(store, "j_orphan", "video");
            store.fail("j_orphan", "ORPHAN_SEGMENT_CANCELED: 该段已不在当前制作稿（已重拆/重排），作业行作废");
            enqueue(store, "j_ok", "script");
            store.fail("j_ok", "boom");
            const r = p.retryFailed("d1");
            assert.equal(r.skippedOrphan, 1, "孤儿作废须单独计数，不静默吞");
            assert.equal(r.requeued, 1, "仅正常失败重排");
            assert.equal(store.job("j_orphan")!.status, "failed", "孤儿行不复活、仍终态留痕");
            assert.equal(store.job("j_ok")!.status, "queued");
            assert.throws(() => p.retryJobManually("d1", "j_orphan"), /已作废/, "单项重试明确拒绝错段复活");
        } finally { p.stop(); store.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("status counts bulk-retryable real jobs only, including segment rows but not exhausted or archived targets", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        enqueue(store, "history-only", "segment_prompt");
        store.succeed("history-only", {});
        enqueue(store, "exhausted", "script");
        store.failCircuit("exhausted", "repeated failure", 6);
        enqueue(store, "removed", "segment_video");
        store.fail("removed", "ORPHAN_SEGMENT_CANCELED");
        enqueue(store, "segment", "segment_video");
        store.fail("segment", "video failed");
        const count = (options?: { excludeEpisodeIds: Set<string> }) =>
            (p.status("d1", options).jobCounts as { retryableFailed: number }).retryableFailed;
        assert.equal(count(), 1);
        assert.equal(count({ excludeEpisodeIds: new Set(["ep1"]) }), 0);
        assert.equal(p.retryFailed("d1").requeued, 1);
        assert.equal(count(), 0);
    } finally {
        p.stop();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("历史 ComfyUI 状态查询失败不会被单项、批量或自动解阻重新派发", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
        enqueue(store, "unknown", "segment_video");
        store.claimById("unknown");
        store.markRunning("unknown", "same-provider-attempt");
        store.fail("unknown", "TASK_FAILED: 查询 ComfyUI 任务状态失败: TypeError: fetch failed");
        enqueue(store, "confirmed", "segment_video");
        store.fail("confirmed", "TASK_FAILED: 工作流缺少必需输入");
        enqueue(store, "cast-missing-parent", "cast_image");
        store.fail("cast-missing-parent", "参考图失败");

        const before = store.job("unknown")!;
        const status = p.status("d1") as any;
        assert.equal(status.jobCounts.retryableFailed, 1);
        assert.match(status.segmentJobs.find((item: any) => item.jobId === "unknown").retryBlockReason, /原任务/);
        assert.throws(() => p.retryJobManually("d1", "unknown"), /原任务状态未核验/);

        const result = p.retryFailed("d1");
        assert.equal(result.requeued, 1);
        assert.equal((result as any).skippedUnverified, 1);
        assert.equal(store.job("confirmed")!.status, "queued");
        assert.deepEqual(store.job("unknown"), before);
        assert.equal(p.recoverStaleBlockers({ olderThanMs: 0, circuitOlderThanMs: 0 }), 0);
        assert.deepEqual(store.job("unknown"), before);
    } finally { p.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("retry-job only consumes the failure the user confirmed, even after the same job fails again", async () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    const app = express();
    app.use(express.json());
    registerDramaPipelineRoutes(app, p);
    const server = app.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/drama/d1/pipeline";
        const retry = (body: Record<string, unknown>) => fetch(base + "/retry-job", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const status = async () => (await (await fetch(base + "/status")).json()) as { segmentJobs: any[]; inbox: any[] };
        p.segmentQueue = async () => [];
        const jobId = "same-slot";
        enqueue(store, jobId, "segment_prompt");
        store.claimById(jobId);
        store.fail(jobId, "failed");
        const first = (await status()).segmentJobs[0];
        const version = first.retryVersion;
        assert.ok(version);
        assert.equal((await status()).inbox[0].retryVersion, version);
        const request = { jobId, retryVersion: version };
        const pair = await Promise.all([retry(request), retry(request)]);
        assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
        assert.equal(store.job(jobId)?.status, "queued");

        // The cached queue can still show the first failure after a new attempt.
        p.peekSegmentQueueCache = () => [first];
        assert.equal((await status()).segmentJobs[0].status, "queued");
        store.claimById(jobId);
        store.fail(jobId, "failed");
        const second = store.job(jobId);
        const current = (await status()).segmentJobs[0];
        assert.notEqual(current.retryVersion, version);
        assert.equal((await retry(request)).status, 409);
        assert.deepEqual(store.job(jobId), second);
        assert.equal((await retry({ jobId, retryVersion: current.retryVersion })).status, 200);
        store.fail(jobId, "failed");
        assert.equal((await retry({ jobId })).status, 200, "old clients still work");
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        p.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("stale retry cannot replace a newer running task, even for a legacy caller", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const peer = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t", resolveArchivedEpisodes: () => {
        peer.requeueForRetry("job");
        peer.claimById("job");
        peer.markRunning("job", "new-task");
        return new Set();
    } });
    try {
        enqueue(store, "job", "video");
        store.fail("job", "failed");
        assert.throws(() => p.retryJobManually("d1", "job"), /已变化/);
        assert.equal(store.job("job")?.task_id, "new-task");
        store.fail("job", "failed again");
        assert.equal(p.retryFailed("d1").requeued, 0);
        assert.equal(store.job("job")?.task_id, "new-task");
    } finally { p.stop(); peer.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("cast retries bind the exact assets parent and cannot replay an earlier parent attempt", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        const parent = "d1:ep1:assets";
        enqueue(store, parent, "assets");
        enqueue(store, "child", "cast_image");
        store.fail("child", "failed");
        store.succeed(parent, {});
        const child = () => (p.status("d1").jobs as any[]).find(row => row.id === "child");
        const { retryVersion } = child();
        assert.equal(p.retryJobManually("d1", "child", retryVersion).jobId, parent);
        store.failCircuit(parent, "failed again", 6);
        assert.throws(() => p.retryJobManually("d1", "child", retryVersion), /已变化/);
        assert.equal(child().retryExhausted, true);
        store.failCircuit(parent, "failed again", 1);
        enqueue(store, "child2", "cast_image");
        store.fail("child2", "another failure");
        assert.equal(p.retryFailed("d1").requeued, 1, "parent and both display rows count as one execution");
        store.fail(parent, "failed");
        const db = new DatabaseSync(file);
        try {
            db.prepare("UPDATE drama_pipeline_jobs SET drama_id='other', attempt=0 WHERE id=?").run(parent);
            assert.ok(child().retryBlockReason);
            assert.throws(() => p.retryJobManually("d1", "child"), /CAST_IMAGE_PARENT_MISSING/);
            assert.equal(p.retryFailed("d1").requeued, 0);
            assert.equal(store.job(parent)?.status, "failed");
        } finally { db.close(); }
    } finally { p.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("automatic recovery cannot displace a task that was retried after its scan", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const peer = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        store.upsert({ dramaId: "d1" });
        enqueue(store, "job", "script");
        enqueue(store, "next", "assets");
        store.fail("job", "fetch failed");
        const list = store.listJobs.bind(store);
        store.listJobs = (dramaId, statuses) => {
            const rows = list(dramaId, statuses);
            if (statuses?.includes("failed")) {
                peer.requeueForRetry("job");
                peer.claimById("job");
                peer.markRunning("job", "new-task");
            }
            return rows;
        };
        assert.equal(p.recoverStaleBlockers({ olderThanMs: 0 }), 0);
        assert.equal(store.job("job")?.task_id, "new-task");
    } finally { p.stop(); peer.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("retry and status use the current exact segment owner and retain historical failures", async () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    const app = express();
    app.use(express.json());
    registerDramaPipelineRoutes(app, p);
    const server = app.listen(0, "127.0.0.1");
    const raw = new DatabaseSync(file);
    try {
        await once(server, "listening");
        p.segmentQueue = async () => [];
        store.upsert({ dramaId: "d1", status: "paused", pauseReason: "manual" });
        const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/drama/d1/pipeline";
        function row(id: string, kind: string, episodeId: string, segmentId: string, status: "failed" | "succeeded" | "queued", at: string) {
            store.enqueue({ id, dramaId: "d1", episodeId, kind, stage: kind, dedupeKey: id, payload: { episodeId, segmentId } });
            if (status === "failed") { store.markRunning(id, `task-${id}`); store.fail(id, "confirmed failure"); }
            if (status === "succeeded") { store.markRunning(id, `task-${id}`); store.succeed(id, { result: id }); }
            raw.prepare("UPDATE drama_pipeline_jobs SET created_at=?, updated_at=? WHERE id=?").run(at, at, id);
        }
        const older = "2026-12-01T00:00:00.000Z", recent = "2026-12-02T00:00:00.000Z";
        row("old-video", "segment_video", "ep1", "same", "failed", older);
        row("ok-video", "segment_video", "ep1", "same", "succeeded", recent);
        row("old-writer", "segment_prompt", "ep1", "same", "failed", older);
        row("current-writer", "segment_prompt", "ep1", "same", "failed", recent);
        row("other-episode", "segment_video", "ep2", "same", "failed", recent);
        row("active-owner", "segment_video", "ep1", "busy", "queued", older);
        row("late-old-failure", "segment_video", "ep1", "busy", "failed", recent);
        // A late callback on old work cannot turn it back into the active retry owner.
        raw.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run("2026-12-03T00:00:00.000Z", "old-video");
        const preserved = ["old-video", "ok-video", "old-writer", "active-owner", "late-old-failure"].map(id => store.job(id));
        const status = await (await fetch(base + "/status")).json() as any;
        assert.equal(status.jobCounts.retryableFailed, 2);
        assert.equal(status.jobCounts.currentFailed, 2);
        assert.equal(status.jobCounts.historicalSegmentFailures, 3);
        assert.equal(status.episodeExecution.ep1.failed, 1);
        assert.equal(new Set(status.segmentJobs.map((j: any) => j.id)).size, 7);
        assert.equal(status.segmentJobs.find((j: any) => j.id === "seg:ep1:same:video").jobId, "ok-video");
        assert.equal(status.segmentJobs.find((j: any) => j.jobId === "old-writer").historicalSegmentJob, true);
        assert.match(status.segmentJobs.find((j: any) => j.jobId === "old-video").retryBlockReason, /接管/);
        assert.ok(status.inbox.some((j: any) => j.jobId === "current-writer"));
        assert.ok(!status.inbox.some((j: any) => ["old-video", "old-writer", "late-old-failure"].includes(j.jobId)));
        const stale = status.segmentJobs.find((j: any) => j.jobId === "old-video");
        const failedRetry = await fetch(base + "/retry-job", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ jobId: stale.jobId, retryVersion: stale.retryVersion }) });
        assert.equal(failedRetry.status, 400);
        assert.match(await failedRetry.text(), /接管/);
        assert.equal(p.retryFailed("d1").requeued, 2);
        assert.equal(store.job("current-writer")!.status, "queued");
        assert.equal(store.job("other-episode")!.status, "queued");
        assert.equal(store.get("d1")!.status, "paused");
        assert.equal(store.jobPayload(store.job("current-writer")!).manualPauseRevision, store.get("d1")!.revision);
        assert.deepEqual(preserved.map(row => store.job(row!.id)), preserved);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        p.stop(); raw.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("retry CAS rejects a replacement owner inserted by a second SQLite connection after the scan", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const peer = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        const payload = { episodeId: "ep1", segmentId: "clip" };
        store.enqueue({ id: "failed", dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: "failed", payload });
        store.fail("failed", "ECONNREFUSED");
        const observed = store.job("failed")!;
        const original = store.segmentRetryBlockReason.bind(store);
        let once = false;
        store.segmentRetryBlockReason = job => {
            const value = original(job);
            if (!once) {
                once = true;
                peer.enqueue({ id: "replacement", dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: "replacement", payload });
            }
            return value;
        };
        assert.throws(() => p.retryJobManually("d1", "failed"), /已变化/);
        assert.deepEqual(store.job("failed"), observed);
        assert.equal(store.job("replacement")?.status, "queued");
    } finally { p.stop(); peer.close(); store.close(); fs.rmSync(dir, { recursive:true, force:true }); }
});

test("one unverified active multi-Clip receipt blocks only its own failed member", () => {
    const { dir, file } = fixture();
    const store = new PipelineStore(file);
    const p = new DramaPipeline({ store, token: "t" });
    try {
        store.upsert({ dramaId: "d1" });
        const command = { operation:"h3-run",mode:"video",idempotencyKey:"parent-task",projectId:"canvas",nodeId:"node",segmentId:"h",segmentIds:["h","m"] };
        store.enqueue({ id:"head",dramaId:"d1",episodeId:"ep1",kind:"segment_video",stage:"segment_video",dedupeKey:"head",
            payload:{ episodeId:"ep1",segmentId:"head",canvasSegmentId:"h",videoSubmission:{ targetId:"head",command,
                groupMembers:[{targetId:"head",canvasSegmentId:"h"},{targetId:"member",canvasSegmentId:"m"}],requestedMs:1000,storageKey:"" } } });
        for (const id of ["member","unrelated"]) {
            store.enqueue({ id,dramaId:"d1",episodeId:"ep1",kind:"segment_video",stage:"segment_video",dedupeKey:id,payload:{episodeId:"ep1",segmentId:id} });
            store.fail(id,"confirmed failure");
        }
        const before = store.job("head");
        const status = p.status("d1") as any;
        assert.match(status.segmentJobs.find((j:any)=>j.jobId==="member").retryBlockReason,/多 Clip/);
        assert.equal(status.jobCounts.retryableFailed,1);
        assert.throws(()=>p.retryJobManually("d1","member"),/多 Clip/);
        assert.equal(p.retryFailed("d1").requeued,1);
        assert.equal(store.job("member")!.status,"failed");
        assert.equal(store.job("unrelated")!.status,"queued");
        assert.deepEqual(store.job("head"),before);
    } finally {p.stop();store.close();fs.rmSync(dir,{recursive:true,force:true});}
});

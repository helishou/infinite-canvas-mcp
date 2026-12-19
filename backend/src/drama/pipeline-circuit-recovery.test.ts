import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-circuit-"));
    const file = path.join(directory, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, kind TEXT, status TEXT, created_at TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "auto", mediaMode: "auto" } as never);
    const pipeline = new DramaPipeline({ store, token: "t" } as never);
    for (const [id, stage, payload] of [
        ["prompts", "prompts", {}],
        ["legacy-prompt", "segment_prompt", { segmentIndex: 1 }],
    ] as const) {
        store.enqueue({ id, dramaId: "drama", episodeId: "ep", kind: stage, stage, dedupeKey: id, payload });
        store.succeed(id, {});
    }
    // 自愈会 wake() 排一个延时 tick；测试收尾先停掉它，否则关库后还会触发「database is not open」。
    t.after(() => { pipeline.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return { store, pipeline };
}

function segmentVideo(store: PipelineStore, index: number, status: "queued" | "failed" | "succeeded", error = "", segmentId?: string) {
    const id = `drama:ep:segment_video:${index}`;
    store.enqueue({ id, dramaId: "drama", episodeId: "ep", kind: "segment_video", stage: "segment_video", dedupeKey: id, payload: { episodeId: "ep", segmentIndex: index, ...(segmentId ? { segmentId, canvasSegmentId: `clip-${segmentId}` } : {}) } } as never);
    const toRunning = () => store.db.prepare("UPDATE drama_pipeline_jobs SET status=\u0027running\u0027 WHERE id=?").run(id);
    if (status === "failed") {
        toRunning();
        store.fail(id, error);
    } else if (status === "succeeded") {
        toRunning();
        store.succeed(id, {});
    }
    return id;
}

test("自愈：失败的段挡住了后续段时会重新排队并重置 attempt", t => {
    const { store, pipeline } = fixture(t);
    const failed = segmentVideo(store, 0, "failed", "TASK_FAILED: fetch failed");
    segmentVideo(store, 1, "queued");
    const stale = new Date(Date.now() - 40 * 60_000).toISOString();
    store.db.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run(stale, failed);

    assert.equal(pipeline.recoverStaleBlockers(), 1);
    const job = store.job(failed)!;
    assert.equal(job.status, "queued");
    assert.equal(job.attempt, 0, "重排必须重置 attempt，否则 retryFailed 仍会跳过它");
});

test("自愈：没有作业在等它时不动，避免把历史失败重新花钱跑一遍", t => {
    const { store, pipeline } = fixture(t);
    const failed = segmentVideo(store, 0, "failed", "TASK_FAILED: fetch failed");
    const stale = new Date(Date.now() - 40 * 60_000).toISOString();
    store.db.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run(stale, failed);

    assert.equal(pipeline.recoverStaleBlockers(), 0);
    assert.equal(store.job(failed)!.status, "failed");
});

test("自愈：资源占用熔断的占用任务仍在跑时不解除", t => {
    const { store, pipeline } = fixture(t);
    const failed = segmentVideo(store, 0, "queued");
    store.db.prepare("UPDATE drama_pipeline_jobs SET status=\u0027running\u0027 WHERE id=?").run(failed);
    store.failCircuit(failed, "RESOURCE_BUSY_CIRCUIT: H3 Clip 正被任务 5f0c9a3e-1111-2222-3333-444455556666 占用", 6);
    segmentVideo(store, 1, "queued");
    store.db.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run(new Date(Date.now() - 40 * 60_000).toISOString(), failed);
    store.db.prepare("INSERT INTO tasks(id, kind, status, created_at, updated_at) VALUES(?,?,?,?,?)")
        .run("5f0c9a3e-1111-2222-3333-444455556666", "canvas-h3-run", "running", new Date().toISOString(), new Date().toISOString());

    assert.equal(pipeline.recoverStaleBlockers(), 0);
    assert.equal(store.job(failed)!.status, "failed");
});

test("自愈：新近失败（未过静默期）不动，先让退避重试跑完", t => {
    const { store, pipeline } = fixture(t);
    segmentVideo(store, 0, "failed", "TASK_FAILED: fetch failed");
    segmentVideo(store, 1, "queued");

    assert.equal(pipeline.recoverStaleBlockers(), 0);
});

test("video self-heal follows the exact Clip edge, not the episode ordinal", t => {
    const { store, pipeline } = fixture(t);
    for (const stage of ["video"]) {
        store.enqueue({ id: stage, dramaId: "drama", episodeId: "ep", kind: stage, stage, dedupeKey: stage, payload: {} });
        store.succeed(stage, {});
    }
    store.enqueue({ id: "next-prompt", dramaId: "drama", episodeId: "ep", kind: "segment_prompt", stage: "segment_prompt",
        dedupeKey: "next-prompt", payload: { segmentId: "next", segmentIndex: 1 } });
    store.succeed("next-prompt", {});
    const unrelated = segmentVideo(store, 0, "failed", "ECONNREFUSED", "unrelated");
    const previous = segmentVideo(store, 2, "failed", "ECONNREFUSED", "previous");
    segmentVideo(store, 1, "queued", "", "next");
    (pipeline as any).segmentQueueReader = { readVideoDependencies: () => new Map([
        ["unrelated", null], ["previous", null],
        ["next", { previousSegmentId: "previous", previousCanvasSegmentId: "clip-previous",
            previousActive: false, previousReady: false }],
    ]) };
    assert.equal(pipeline.recoverStaleBlockers({ olderThanMs: 0 }), 1);
    assert.equal(store.job(unrelated)?.status, "failed");
    assert.equal(store.job(previous)?.status, "queued");
});

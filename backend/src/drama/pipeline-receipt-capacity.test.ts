import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { PipelineStore } from "./pipeline-store.js";
import { DramaPipeline } from "./pipeline.js";
import { jobObservationWait } from "./pipeline/execution.js";
import { recoverTasks, type RecoveryPorts } from "./pipeline/recovery.js";

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "receipt-capacity-"));
    const path = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(path);
    const store = new PipelineStore(path);
    const peer = new PipelineStore(path);
    t.after(() => { peer.close(); store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    const add = (id: string, dramaId = "drama", kind = "segment_video", episodeId = "ep") => {
        store.enqueue({ id, dramaId, episodeId, kind, stage: kind, dedupeKey: id, payload: { segmentId: id } });
        return store.job(id)!;
    };
    return { db, store, peer, add };
}

test("account admission claims only the actual remaining SQLite slot across schedulers and deduplicates bound tasks", t => {
    const { db, store, peer, add } = fixture(t);
    for (const id of ["other-1", "other-2", "other-3"]) db.createTask(id, "canvas-image", {}, {});
    const one = add("one"), two = add("two", "other-drama");
    assert.equal(store.activeAccountCount(), 3);
    assert.ok(store.claimById(one.id, one, 4));
    assert.equal(peer.activeAccountCount(), 4);
    assert.equal(peer.claimById(two.id, two, 4), undefined, "a second scheduler can't claim the same last slot");
    assert.equal(peer.job(two.id)?.status, "queued");
    db.createTask("one-receipt", "canvas-h3-run", {}, {});
    store.markRunning(one.id, "one-receipt");
    assert.equal(peer.activeAccountCount(), 4, "the bound task and its reservation share one slot");
    db.updateTask("other-1", { status: "succeeded" });
    assert.ok(peer.claimById(two.id, two, 4), "actual terminal releases one slot");
    assert.equal(store.activeAccountCount(), 4);
});

test("authoritative missing bound receipt releases capacity and keeps the exact original attempt recoverable", async t => {
    const { db, store, add } = fixture(t);
    const row = add("one");
    assert.ok(store.claimById(row.id, row));
    store.markRunning(row.id, "original-task");
    const before = store.job(row.id)!;
    let observation: "http404" | "missing" | "foreign" | "running" | "done" = "http404";
    const inspected: string[] = [];
    let notifications = 0;
    const ports: RecoveryPorts = {
        store, episodeIds: async () => [], segmentIds: async () => undefined,
        readTask: async id => {
            inspected.push(id);
            if (observation === "http404") throw new Error("HTTP 404 GET /tasks/original-task");
            if (observation === "missing") return null;
            if (observation === "foreign") return { id: "different-task", status: "succeeded" };
            return { id, kind: "canvas-h3-run", status: observation === "running" ? "running" : "succeeded" };
        },
        locallyRunning: () => false, repairResult: async () => undefined, retryTime: () => 1,
        afterCommit: () => { notifications++; },
    };
    await recoverTasks("drama", ports);
    assert.deepEqual(store.job(row.id), before, "a proxy 404 alone proves nothing");
    assert.equal(store.activeAccountCount(), 1);
    observation = "missing";
    await recoverTasks("drama", ports);
    const held = store.job(row.id)!;
    assert.equal(held.status, "running"); assert.equal(held.task_id, before.task_id); assert.equal(held.attempt, before.attempt);
    assert.match(String(jobObservationWait(held, store.jobPayload(held))), /原任务已不可查/);
    assert.deepEqual(store.runningCounts(), []);
    assert.equal(store.activeAccountCount(), 0);
    assert.equal(store.recoverStaleRunning("drama", 0), 0);
    assert.equal(store.claimById(held.id), undefined);
    await recoverTasks("drama", ports);
    observation = "foreign";
    await recoverTasks("drama", ports);
    assert.deepEqual(store.job(row.id), held);
    assert.equal(notifications, 1, "polling an unchanged hold must not re-wake or mutate");
    observation = "running";
    db.createTask("original-task", "canvas-h3-run", {}, {});
    await recoverTasks("drama", ports);
    assert.equal(store.jobPayload(store.job(row.id)!).receiptMissingForTaskId, undefined);
    assert.equal(store.job(row.id)?.task_id, "original-task");
    assert.equal(store.activeAccountCount(), 1);
    observation = "done";
    db.updateTask("original-task", { status: "succeeded" });
    await recoverTasks("drama", ports);
    assert.equal(store.job(row.id)?.status, "succeeded");
    assert.equal(store.job(row.id)?.task_id, "original-task");
    assert.equal(store.job(row.id)?.attempt, before.attempt);
    assert.equal(store.activeAccountCount(), 0);
    assert.deepEqual(new Set(inspected), new Set(["original-task"]));
});

test("a held missing receipt does not take the only episode window from independent work", async t => {
    const { store, add } = fixture(t);
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "auto", mediaMode: "auto" });
    const missing = add("missing");
    assert.ok(store.claimById(missing.id, missing));
    store.markRunning(missing.id, "missing-receipt");
    store.setJobRecovery(missing.id, { receiptMissingForTaskId: "missing-receipt", awaitingObservationForTaskId: "missing-receipt" });
    const other = add("independent", "drama", "script", "ep2");
    const pipeline = new DramaPipeline({ token: "t", store, episodeWindow: 1 } as any);
    t.after(() => pipeline.stop());
    // Assert dispatch via the real SQLite claim, without launching a provider.
    (pipeline as any).episodeWindowOf = () => 1;
    (pipeline as any).jobAllowed = () => true;
    (pipeline as any).launchJob = () => undefined;
    await (pipeline as any).rebuildRuntimeState();
    (pipeline as any).dispatch(store.get("drama")!);
    assert.equal(store.job(other.id)?.status, "running");
    assert.equal(store.job(missing.id)?.task_id, "missing-receipt");
});

test("parked receipt reconciliation releases missing slots and settles an original receipt without resuming or retrying", async t => {
    const { db, store, add } = fixture(t);
    store.upsert({ dramaId: "pause", status: "paused", pauseReason: "paused_by_user" });
    store.upsert({ dramaId: "done", status: "completed" });
    const missing = add("missing", "pause"), settled = add("settled", "done"), failed = add("failed", "pause");
    for (const row of [missing, settled, failed]) {
        assert.ok(store.claimById(row.id, row));
        store.markRunning(row.id, row.id + "-original");
    }
    db.createTask("settled-original", "canvas-h3-run", {}, {});
    db.updateTask("settled-original", { status: "succeeded" });
    db.createTask("failed-original", "canvas-h3-run", {}, {});
    db.updateTask("failed-original", { status: "failed", error: "terminal native task" });
    const reads: string[] = [];
    const pipeline = new DramaPipeline({ token: "t", store, readRecoveryTask: async id => {
        reads.push(id);
        return db.getTask(id) || null;
    } });
    t.after(() => pipeline.stop());
    // Trigger from the same place the running loop rebuilds its counters.
    await (pipeline as any).rebuildRuntimeState();
    for (let i = 0; i < 50 && (pipeline as any).parkedReceiptScans.size; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(store.get("pause")?.status, "paused");
    assert.equal(store.get("done")?.status, "completed");
    assert.equal(store.job("missing")?.task_id, "missing-original");
    assert.equal(store.jobPayload(store.job("missing")!).receiptMissingForTaskId, "missing-original");
    assert.equal(store.job("settled")?.status, "succeeded");
    assert.equal(store.job("failed")?.status, "failed");
    assert.equal(store.job("failed")?.attempt, 1);
    assert.deepEqual(new Set(reads), new Set(["missing-original", "settled-original", "failed-original"]));
});

test("a receipt recreated during observation is not freed by the stale missing result", async t => {
    const { db, store, add } = fixture(t);
    const row = add("race");
    assert.ok(store.claimById(row.id, row));
    store.markRunning(row.id, "reappeared");
    const before = store.job(row.id)!;
    const ports: RecoveryPorts = {
        store, episodeIds: async () => [], segmentIds: async () => undefined,
        readTask: async id => {
            // Task center creates the receipt on a separate connection after
            // the missing snapshot but before the scheduler's write.
            db.createTask(id, "canvas-h3-run", {}, {});
            return null;
        },
        locallyRunning: () => false, repairResult: async () => undefined, retryTime: () => 1,
        afterCommit: () => assert.fail("stale missing observation must not commit"),
    };
    await recoverTasks("drama", ports);
    assert.deepEqual(store.job(row.id), before);
    assert.equal(store.activeAccountCount(), 1);
});

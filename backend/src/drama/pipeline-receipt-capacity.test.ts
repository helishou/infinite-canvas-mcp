import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { recordTake } from "./clip-video-versions.js";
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
    return { db, store, peer, add, path };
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

test("parked direct prompt rows settle exact terminal receipts but never restart the task", async t => {
    const { store, add } = fixture(t);
    store.upsert({ dramaId: "paused-prompts", status: "paused", pauseReason: "paused_by_user" });
    store.upsert({ dramaId: "running-prompts", status: "running" });
    const receipts = new Map<string, { id: string; kind: string; status: string; error?: string }>();
    for (const [id, drama, status, kind] of [
        ["canceled", "paused-prompts", "cancelled", "canvas-text"],
        ["empty", "manual-draft", "succeeded", "canvas-text"],
        ["busy", "paused-prompts", "running", "canvas-text"],
        ["wrong-kind", "paused-prompts", "failed", "canvas-video"],
        ["missing", "paused-prompts", "", "canvas-text"],
        ["running-drama", "running-prompts", "failed", "canvas-text"],
    ]) {
        add(id, drama, "segment_prompt");
        const taskId = id + "-receipt";
        if (status) receipts.set(taskId, { id: taskId, kind, status, error: "original receipt error" });
        if (id !== "empty") store.backfillTaskId(id, taskId);
        store.setJobRecovery(id, { directWrite: true, recoveryTaskId: id === "empty" ? taskId : "older-receipt" });
    }
    add("scheduler-only", "paused-prompts", "segment_prompt");
    const reads: string[] = [];
    const pipeline = new DramaPipeline({ token: "t", store, readRecoveryTask: async id => {
        reads.push(id);
        return receipts.get(id) || null;
    } });
    t.after(() => pipeline.stop());
    const scan = async () => {
        await (pipeline as any).rebuildRuntimeState();
        for (let i = 0; i < 50 && (pipeline as any).parkedReceiptScans.size; i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
    };
    await scan();
    assert.equal(store.get("paused-prompts")?.status, "paused");
    assert.equal(store.get("manual-draft"), undefined);
    assert.equal(store.job("canceled")?.status, "failed");
    assert.equal(store.job("canceled")?.task_id, "canceled-receipt");
    assert.match(store.job("canceled")?.error || "", /original receipt error/);
    assert.equal(store.job("empty")?.status, "failed");
    assert.match(store.job("empty")?.error || "", /未写回画布/);
    for (const id of ["busy", "wrong-kind", "missing", "scheduler-only", "running-drama"]) {
        assert.equal(store.job(id)?.status, "queued");
    }
    assert.deepEqual(new Set(reads), new Set(["canceled-receipt", "empty-receipt", "busy-receipt", "wrong-kind-receipt", "missing-receipt"]));
    const canceled = store.job("canceled");
    await scan();
    assert.deepEqual(store.job("canceled"), canceled);
    assert.equal(canceled?.attempt, 0);
});

test("parked prompt settlement updates the owning pending card but cannot overwrite another attempt", async t => {
    const { db, store, path } = fixture(t);
    const dramaId = "drama";
    const episodeId = "ep";
    const projectId = "ep-canvas";
    db.upsertCanvasFolder({ id: dramaId, name: dramaId, isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: projectId, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: episodeId, dramaId, canvasId: projectId, episodeNumber: 1, title: episodeId, synopsis: "" });
    const raw = new DatabaseSync(path);
    try {
        const row = raw.prepare(`INSERT INTO episode_segment_prompt_states(episode_id,segment_id,prompt_status,task_id,updated_at)
            VALUES (?,?,'running',?,?)`);
        for (const segmentId of ["owned", "new-attempt", "wrong-canvas"]) {
            row.run(episodeId, segmentId, segmentId === "new-attempt" ? "newer-task" : segmentId + "-task", new Date().toISOString());
            db.ensureSegmentPromptJobRow({ id: episodeId, dramaId }, segmentId, segmentId + "-task");
        }
        const ports: RecoveryPorts = {
            store, episodeIds: async () => [], segmentIds: async () => undefined,
            readTask: async id => {
                const segmentId = id.slice(0, -"-task".length);
                return { id, kind: "canvas-text", status: "failed", segmentId,
                    projectId: segmentId === "wrong-canvas" ? "other-canvas" : projectId };
            },
            locallyRunning: () => false, repairResult: async () => assert.fail("cannot write prompt"), retryTime: () => assert.fail("cannot retry"),
            afterCommit: () => assert.fail("cannot dispatch"),
        };
        await recoverTasks(dramaId, ports, true);
        const status = (segmentId: string) => raw.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE segment_id=?").get(segmentId)?.prompt_status;
        assert.equal(status("owned"), "failed");
        assert.equal(status("new-attempt"), "running");
        assert.equal(status("wrong-canvas"), "running");
        assert.equal(store.listJobs(dramaId).find(job => store.jobPayload(job).segmentId === "wrong-canvas")?.status, "queued");
    } finally { raw.close(); }
});

for (const mode of ["expired", "pruned", "pruned-take", "child-and-take", "wrong-kind", "live-child", "misbound-live", "foreign-take", "gone-file", "wrong-owner", "group", "stale-read"] as const) {
    test(`missing local H3 parent: ${mode} only settles exact standalone ownership once`, async t => {
        const { db, store, add, path } = fixture(t);
        db.upsertCanvasFolder({ id: "drama", name: "D", isDrama: true, createdAt: new Date().toISOString() });
        db.createCanvasProject({ id: "canvas", nodes: [], connections: [] });
        db.upsertDramaEpisode({ id: "ep", dramaId: "drama", canvasId: "canvas", episodeNumber: 1, title: "E", synopsis: "" });
        const id = "parent", target = "target", physical = "clip";
        add(target);
        const command = { idempotencyKey: id, mode: "video", operation: "h3-run", projectId: mode === "wrong-owner" ? "other" : "canvas",
            nodeId: "node", segmentId: physical, segmentIds: mode === "group" ? [physical, "clip-b"] : [physical] };
        store.setJobRecovery(target, { canvasSegmentId: physical, videoSubmission: { targetId: target, command, storageKey: "", requestedMs: 1500,
            ...(mode === "group" ? { groupMembers: [{ targetId: target, canvasSegmentId: physical }, { targetId: "b", canvasSegmentId: "clip-b" }] } : {}) } });
        assert.ok(store.claimById(target));
        store.markRunning(target, id);
        if (!["expired", "stale-read"].includes(mode)) db.recordTaskTombstone(id, mode === "wrong-kind" ? "canvas-text" : "canvas-h3-run",
            "succeeded", "2025-01-01", "2025-01-01", 1);
        if (mode === "live-child" || mode === "misbound-live") db.createTask("child", "canvas-video", {
            projectId: mode === "misbound-live" ? "foreign" : "canvas", nodeId: "node", segmentId: physical,
        }, { parentTaskId: id });
        if (mode === "child-and-take") {
            db.createTask("child", "canvas-video", { projectId: "canvas", nodeId: "node", segmentId: physical }, { parentTaskId: id });
            db.updateTask("child", { status: "succeeded" });
        }
        if (mode === "pruned-take" || mode === "child-and-take" || mode === "foreign-take" || mode === "gone-file") {
            const filePath = path + ".testmedia";
            if (mode !== "gone-file") writeFileSync(filePath, "owned");
            db.upsertMediaFile({ storageKey: "video:take", mimeType: "video/mp4", bytes: 5, filePath, durationMs: 1500, width: null, height: null, createdAt: new Date().toISOString() });
            recordTake(db, { episodeId: "ep", ownerId: mode === "foreign-take" ? "foreign" : target, kind: "video", taskId: id, storageKey: "video:take" });
        }
        const ports: RecoveryPorts = { store, episodeIds: async () => [], segmentIds: async () => undefined,
            locallyRunning: () => false, readTask: async () => null,
            repairResult: async () => assert.fail("no writeback or generation"), retryTime: () => assert.fail("no automatic retry"),
            afterCommit: () => {} };
        await recoverTasks("drama", ports);
        if (["expired","wrong-kind","live-child","misbound-live","wrong-owner","group","stale-read"].includes(mode)) {
            assert.equal(store.job(target)?.status, "running", "first miss releases only occupancy");
            await recoverTasks("drama", ports);
            assert.equal(store.job(target)?.status, "running", "immediate duplicate reads cannot exhaust the hold");
            db.db.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run(new Date(Date.now() - 110_000).toISOString(), target);
            await recoverTasks("drama", ports);
            assert.equal(store.job(target)?.status, "running", "one existing scheduler lease must elapse first");
            db.db.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run(new Date(Date.now() - 121_000).toISOString(), target);
            if (mode === "stale-read") db.createTask(id, "canvas-h3-run", command, {});
            await recoverTasks("drama", ports);
        }
        const final = store.job(target)!;
        if (mode === "pruned-take" || mode === "child-and-take") {
            assert.equal(final.status, "succeeded");
            assert.equal(JSON.parse(final.attempts_json).at(-1).result.storageKey, "video:take");
        } else if (["pruned","expired","foreign-take","gone-file"].includes(mode)) {
            assert.equal(final.status, "failed");
            assert.match(final.error!, /ENGINE_VIDEO_RECEIPT_ARCHIVED: 原任务 parent/);
            assert.equal(store.jobPayload(final).videoSubmission, undefined);
            assert.equal(store.jobPayload(final).receiptMissingForTaskId, undefined);
        } else assert.equal(final.status, "running", "active children, foreign/partial ownership, or reappeared parent stay recoverable");
        assert.equal(final.task_id, id);
        assert.equal(final.attempt, 1);
        await recoverTasks("drama", ports);
        assert.deepEqual(store.job(target), final, "idempotent; preserves the original history");
        assert.deepEqual(store.pendingRetries(), []);
    });
}

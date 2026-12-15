import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";
import { recoverTasks, type RecoveryPorts } from "./pipeline/recovery.js";

function connections(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "direct-owner-"));
    const file = join(dir, "runtime.sqlite");
    // Two independent SQLite connections: the task center and the local dispatcher.
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    return { db, store };
}

test("property: recovery follows the currently bound task, falling back to a receipt only when unbound", async t => {
    const { db, store } = connections(t);
    const failures: string[] = [];
    let checked = 0;
    for (const binding of ["receipt-only", "task-only", "task+old-receipt"]) {
        for (const observation of ["succeeded", "failed", "running", "wrong-id", "unreachable"]) {
            for (const intervening of ["none", "cancel", "replace", "finish"]) {
                const dramaId = "d" + checked++, ep = { id: "ep" + dramaId, dramaId };
                const trace = JSON.stringify({ binding, observation, intervening });
                const bound = binding !== "receipt-only";
                db.ensureSegmentPromptJobRow(ep, "s", bound ? "current" : null);
                const [row] = store.listJobs(dramaId);
                if (binding !== "task-only") store.setJobRecovery(row.id, { recoveryTaskId: bound ? "old" : "current" });
                let checkpoint: JobRow | undefined;
                const requests: string[] = [];
                const ports: RecoveryPorts = {
                    store,
                    readTask: async id => {
                        requests.push(id);
                        if (intervening === "cancel") store.cancelQueuedById(row.id);
                        if (intervening === "replace") db.ensureSegmentPromptJobRow(ep, "s", "replacement");
                        if (intervening === "finish") store.succeed(row.id, { alreadyDone: true });
                        checkpoint = store.job(row.id);
                        if (observation === "unreachable") throw new Error("HTTP 503 GET");
                        if (observation === "wrong-id") return { id: "unrelated", status: "succeeded" };
                        return { id, status: observation };
                    },
                    episodeIds: async () => [], segmentIds: async () => undefined,
                    locallyRunning: () => false, repairResult: async () => assert.fail(trace),
                    recordVideo: () => assert.fail(trace), retryTime: () => assert.fail(trace),
                    afterCommit: () => assert.fail(trace),
                };
                await recoverTasks(dramaId, ports);
                if (requests.length !== 1 || requests[0] !== "current") {
                    failures.push(trace + " requested=" + JSON.stringify(requests));
                    continue;
                }
                const current = store.job(row.id)!;
                if (intervening !== "none" || observation === "wrong-id" || observation === "unreachable") {
                    assert.deepEqual(current, checkpoint, trace);
                } else if (observation === "running") {
                    assert.equal(current.status, "queued", trace);
                    assert.equal(current.task_id, "current", trace);
                    assert.equal(current.attempts_json, "[]", trace);
                } else {
                    assert.equal(current.status, observation, trace);
                    assert.equal(JSON.parse(current.attempts_json).length, 1, trace);
                    await recoverTasks(dramaId, ports);
                    assert.deepEqual(store.job(row.id), current, trace);
                    assert.equal(requests.length, 1, trace);
                }
            }
        }
    }
    assert.equal(checked, 60);
    assert.deepEqual(failures, []);
});

test("property: no local callback may finalize, rebind or requeue a job after direct-write takeover", async t => {
    const { db, store } = connections(t);
    const failures: string[] = [];
    let checked = 0;
    for (const directStatus of ["queued", "running", "succeeded", "failed"] as const) {
        for (const callback of ["success", "failure", "attach-task", "display", "dependency", "busy"]) {
            const dramaId = "show" + checked++, ep = { id: "ep" + dramaId, dramaId };
            const trace = JSON.stringify({ directStatus, callback });
            const taskId = "direct-" + dramaId, id = dramaId + ":" + ep.id + ":segment_prompt:0";
            store.enqueue({ id, dramaId, episodeId: ep.id, kind: "segment_prompt", stage: "segment_prompt", dedupeKey: id,
                payload: { episodeId: ep.id, segmentId: "s", segmentIndex: 0 } });
            const job = store.claimById(id)!;
            let takeover: JobRow | undefined;
            let committed = false;
            await executeClaim(job, {
                store, ownsClaim: () => true, // The original process still has its run token.
                afterCommit: () => { committed = true; },
                execute: async () => {
                    db.createTask(taskId, "canvas-text", {}, {});
                    db.ensureSegmentPromptJobRow(ep, "s", taskId);
                    if (directStatus !== "queued") db.updateTask(taskId, { status: directStatus });
                    takeover = store.job(id);
                    if (callback === "attach-task") store.markRunning(id, "obsolete");
                    if (callback === "display") store.setSegmentJobState(id, "succeeded", null, "obsolete", new Date().toISOString());
                    if (callback === "failure") throw new Error("old error");
                    if (callback === "dependency") throw new Error("H3_NODE_MISSING: missing");
                    if (callback === "busy") throw new Error("H3_CLIP_OCCUPIED: busy");
                    return { done: true };
                },
            });
            assert.equal(takeover?.task_id, taskId, trace);
            assert.equal(takeover.status, directStatus, trace);
            const final = store.job(id)!;
            if (committed || JSON.stringify(takeover) !== JSON.stringify(final)) {
                failures.push(trace + " -> " + final.status + " task=" + final.task_id);
            }
        }
    }
    assert.equal(checked, 24);
    assert.deepEqual(failures, []);
});

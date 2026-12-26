import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";
import { recoverTasks, type RecoveryPorts } from "./pipeline/recovery.js";
import { segmentExecutionTargets } from "./segment-execution.js";

function connections(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "direct-owner-"));
    const file = join(dir, "runtime.sqlite");
    // Two independent SQLite connections: the task center and the local dispatcher.
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    return { db, store };
}

const prompt = `subject_definitions:
演员甲

summary:
演员甲隔门等候

retention_analysis:
N/A

detailed_description:
演员甲听到脚步声，向门边转头。

overall_soundscape:
脚步声

non_diegetic_music:
N/A`;
const modelResult = { texts: [{ content: prompt }] };

function promptCanvas(db: BackendDatabase, ep: { id: string; dramaId: string }) {
    const canvasId = `canvas-${ep.id}`;
    const owner = { kind: "episode" as const, id: ep.id };
    db.upsertCanvasFolder({ id: ep.dramaId, name: ep.dramaId, isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: canvasId, nodes: [{ id: "h3", type: "minimax-h3", metadata: {
        productionOwnerKind: owner.kind, productionOwnerId: owner.id,
        segments: [{ id: "clip", prompt: "", productionClipProjection: { targetId: "s" } }],
    } }], connections: [] });
    db.upsertDramaEpisode({ ...ep, canvasId, episodeNumber: 1, title: ep.id, synopsis: "" });
    return {
        submit: (id: string) => db.createTask(id, "canvas-text", { projectId: canvasId, segmentId: "s" }, {}),
        commit: (id: string) => db.applyCanvasProjectOperations(canvasId, undefined, [{
            type: "update_h3_segment", nodeId: "h3", segmentId: "clip", promptWriteTaskId: id,
            patch: { prompt, promptCustom: false },
        }]),
        read: () => segmentExecutionTargets(db.getCanvasProject(canvasId)?.nodes, owner).get("s")?.clip.prompt,
    };
}

test("property: recovery follows the currently bound task, falling back to a receipt only when unbound", async t => {
    const { db, store } = connections(t);
    const failures: string[] = [];
    let checked = 0;
    for (const binding of ["receipt-only", "task-only", "task+old-receipt"]) {
        for (const observation of ["succeeded", "failed", "running", "wrong-id", "unreachable"]) {
            for (const intervening of ["none", "cancel", "replace", "finish", "commit"]) {
                const dramaId = "d" + checked++, ep = { id: "ep" + dramaId, dramaId };
                const trace = JSON.stringify({ binding, observation, intervening });
                const bound = binding !== "receipt-only";
                const canvas = promptCanvas(db, ep);
                const taskId = `current-${dramaId}`;
                if (bound) canvas.submit(taskId);
                else db.ensureSegmentPromptJobRow(ep, "s", null);
                const [row] = store.listJobs(dramaId);
                if (binding !== "task-only") store.setJobRecovery(row.id, { recoveryTaskId: bound ? "old" : taskId });
                let checkpoint: JobRow | undefined;
                const requests: string[] = [];
                const ports: RecoveryPorts = {
                    store,
                    readTask: async id => {
                        requests.push(id);
                        if (intervening === "cancel") store.cancelQueuedById(row.id);
                        if (intervening === "replace") canvas.submit(`replacement-${dramaId}`);
                        if (intervening === "finish") store.succeed(row.id, { alreadyDone: true });
                        if (intervening === "commit") {
                            // The task center can publish a verified canvas commit
                            // while recovery is waiting on a stale task snapshot.
                            if (!bound) canvas.submit(taskId);
                            db.updateTask(taskId, { status: "succeeded", result: modelResult });
                            assert.equal(store.job(row.id)?.status, "failed", trace);
                            assert.equal(canvas.read(), "", trace);
                            canvas.commit(taskId);
                            assert.equal(store.job(row.id)?.status, "succeeded", trace);
                        }
                        checkpoint = store.job(row.id);
                        if (observation === "unreachable") throw new Error("HTTP 503 GET");
                        if (observation === "wrong-id") return { id: "unrelated", status: "succeeded" };
                        return { id, status: observation, result: observation === "succeeded" ? modelResult : undefined };
                    },
                    episodeIds: async () => [], segmentIds: async () => undefined,
                    locallyRunning: () => false, repairResult: async () => assert.fail(trace),
                    prepareVideo: async () => assert.fail(trace), accountVideo: () => assert.fail(trace), retryTime: () => assert.fail(trace),
                    afterCommit: () => assert.fail(trace),
                };
                await recoverTasks(dramaId, ports);
                if (requests.length !== 1 || requests[0] !== taskId) {
                    failures.push(trace + " requested=" + JSON.stringify(requests));
                    continue;
                }
                const current = store.job(row.id)!;
                assert.equal(canvas.read(), intervening === "commit" ? prompt : "", trace);
                if (intervening !== "none" || observation === "wrong-id" || observation === "unreachable") {
                    assert.deepEqual(current, checkpoint, trace);
                } else if (observation === "running") {
                    assert.equal(current.status, "queued", trace);
                    assert.equal(current.task_id, taskId, trace);
                    assert.equal(current.attempts_json, "[]", trace);
                } else {
                    assert.equal(current.status, "failed", trace);
                    assert.match(current.error || "", observation === "succeeded" ? /尚未写回/ : /^TASK_FAILED:/, trace);
                    assert.equal(JSON.parse(current.attempts_json).length, 1, trace);
                    await recoverTasks(dramaId, ports);
                    assert.deepEqual(store.job(row.id), current, trace);
                    assert.equal(requests.length, 1, trace);
                }
            }
        }
    }
    assert.equal(checked, 75);
    assert.deepEqual(failures, []);
});

test("property: no local callback may finalize, rebind or requeue a job after direct-write takeover", async t => {
    const { db, store } = connections(t);
    const failures: string[] = [];
    let checked = 0;
    for (const directOutcome of ["queued", "running", "model-only", "committed", "failed"] as const) {
        for (const callback of ["success", "failure", "attach-task", "display", "dependency", "busy"]) {
            const dramaId = "show" + checked++, ep = { id: "ep" + dramaId, dramaId };
            const trace = JSON.stringify({ directOutcome, callback });
            const canvas = promptCanvas(db, ep);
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
                    canvas.submit(taskId);
                    if (directOutcome === "running" || directOutcome === "failed") {
                        db.updateTask(taskId, { status: directOutcome });
                    } else if (directOutcome === "model-only" || directOutcome === "committed") {
                        db.updateTask(taskId, { status: "succeeded", result: modelResult });
                        assert.equal(store.job(id)?.status, "failed", trace);
                        assert.match(store.job(id)?.error || "", /尚未写回/, trace);
                        assert.equal(canvas.read(), "", trace);
                        if (directOutcome === "committed") canvas.commit(taskId);
                    }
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
            assert.equal(takeover.status, directOutcome === "committed" ? "succeeded" : directOutcome === "model-only" ? "failed" : directOutcome, trace);
            assert.equal(canvas.read(), directOutcome === "committed" ? prompt : "", trace);
            const final = store.job(id)!;
            if (committed || JSON.stringify(takeover) !== JSON.stringify(final)) {
                failures.push(trace + " -> " + final.status + " task=" + final.task_id);
            }
        }
    }
    assert.equal(checked, 30);
    assert.deepEqual(failures, []);
});

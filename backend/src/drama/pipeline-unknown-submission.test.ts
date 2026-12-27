import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BackendDatabase } from "../db.js";
import { PipelineStore } from "./pipeline-store.js";
import { recoverTasks } from "./pipeline/recovery.js";
import { jobObservationWait } from "./pipeline/execution.js";

test("an exact parked H3 parent releases scheduler occupancy without erasing the original receipt", async t => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-unknown-submission-"));
    const path = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(path);
    const store = new PipelineStore(path);
    t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "auto", mediaMode: "auto" });
    store.enqueue({ id: "job", dramaId: "drama", episodeId: "ep", dedupeKey: "job",
        stage: "video", kind: "segment_video", payload: { segmentId: "clip" } });
    store.markRunning(store.claimById("job")!.id, "parent");
    db.createTask("parent", "canvas-h3-run", { projectId: "canvas" }, {});
    db.updateTask("parent", { status: "failed", error: "ENGINE_VIDEO_STATUS_UNVERIFIED",
        result: { phase: "awaiting_submission_reconciliation" } });
    let notifications = 0;
    let staleReceipt = false;
    const ports: Parameters<typeof recoverTasks>[1] = {
        store, episodeIds: async () => [], segmentIds: async () => undefined, locallyRunning: () => false,
        readTask: async id => {
            const row = db.getTask(id);
            if (staleReceipt && row) {
                db.updateTask(id, { status: "running", error: null, result: { phase: "reconciling_submission" } });
            }
            return row;
        },
        repairResult: async () => assert.fail("no new writes for an uncertain receipt"),
        retryTime: () => assert.fail("no new attempt for an uncertain receipt"), afterCommit: () => { notifications++; },
    };
    staleReceipt = true;
    await recoverTasks("drama", ports);
    assert.deepEqual(store.runningCounts().map(row => ({ ...row })), [{ kind: "segment_video", count: 1 }], "a stale observation cannot release the slot of a recovered live parent");
    staleReceipt = false;
    db.updateTask("parent", { status: "failed", error: "ENGINE_VIDEO_STATUS_UNVERIFIED",
        result: { phase: "awaiting_submission_reconciliation" } });
    await recoverTasks("drama", ports);
    await recoverTasks("drama", ports);
    const parked = store.job("job")!;
    assert.deepEqual(store.runningCounts(), []);
    assert.equal(parked.status, "running");
    assert.equal(parked.attempt, 1);
    assert.equal(parked.task_id, "parent");
    assert.match(jobObservationWait(parked, store.jobPayload(parked))!, /不占调度位/);
    assert.equal(notifications, 1, "repeated sweeps are idempotent");
    db.updateTask("parent", { status: "running", error: null, result: { phase: "reconciling_submission" } });
    await recoverTasks("drama", ports);
    assert.deepEqual(store.runningCounts().map(row => ({ ...row })), [{ kind: "segment_video", count: 1 }], "only the original recovered parent reoccupies its slot");
    assert.equal(store.job("job")!.task_id, "parent");
    db.updateTask("parent", { status: "failed", error: "ENGINE_VIDEO_NOT_SUBMITTED: verified",
        result: { phase: "submission_not_submitted" } });
    await recoverTasks("drama", ports);
    const resolved = store.job("job")!;
    assert.equal(resolved.status, "failed", "a verified rejection makes manual retry possible without dispatching");
    assert.equal(resolved.attempt, 1);
    assert.equal(resolved.task_id, null);
    assert.match(resolved.error!, /ENGINE_VIDEO_NOT_SUBMITTED/);
});

test("orphaned shared-only asset fanout resumes executor instead of declaring every asset complete from one child", async t => {
    const dir=mkdtempSync(join(tmpdir(),"shared-assets-recovery-"));
    const file=join(dir,"runtime.sqlite");
    const db=new BackendDatabase(file); const store=new PipelineStore(file);
    t.after(()=>{store.close();db.close();rmSync(dir,{recursive:true,force:true})});
    store.upsert({dramaId:"drama",status:"running",reviewMode:"auto",mediaMode:"auto"});
    store.enqueue({id:"assets",dramaId:"drama",episodeId:"ep",dedupeKey:"assets",kind:"assets",stage:"assets",payload:{sharedImageRecovery:true}});
    store.markRunning(store.claimById("assets")!.id,"old-child");
    const ports:Parameters<typeof recoverTasks>[1]={store,episodeIds:async()=>[],segmentIds:async()=>undefined,
        locallyRunning:()=>false,readTask:async()=>assert.fail("do not infer fanout completion from child"),
        repairResult:async()=>assert.fail("no direct material write"),retryTime:()=>0,afterCommit:()=>{}};
    await recoverTasks("drama",ports);
    assert.equal(store.job("assets")?.status,"queued"); assert.equal(store.job("assets")?.attempt,0);
    assert.equal(store.jobPayload(store.job("assets")!).sharedImageRecovery,true);
});

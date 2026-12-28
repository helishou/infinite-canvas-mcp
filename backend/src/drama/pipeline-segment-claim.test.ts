import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { QueueIndex } from "./pipeline/gates.js";
import { currentSegmentJobs, segmentJobIdentity } from "./pipeline/segment-job-identity.js";

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "stable-segment-claim-"));
    const file = join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    const store = new PipelineStore(file), peer = new PipelineStore(file);
    t.after(() => { peer.close(); store.close(); raw.close(); rmSync(dir, { recursive: true, force: true }); });
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "auto", mediaMode: "auto" });
    const add = (id: string, kind = "segment_video", time = "2026-01-01T00:00:00.000Z", extra: Record<string, unknown> = {}, target = "clip", episode = "ep") => {
        store.enqueue({ id, dramaId: "drama", episodeId: episode, kind, stage: kind, dedupeKey: id,
            payload: { episodeId: episode, segmentId: target, ...extra } });
        raw.prepare("UPDATE drama_pipeline_jobs SET created_at=?,updated_at=? WHERE id=?").run(time,time,id);
        return store.job(id)!;
    };
    const queue = () => new QueueIndex(store.listJobs("drama"), row => store.jobPayload(row));
    return { store, peer, add, queue, raw };
}
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";

test("an obsolete automatic ordinal row cannot send another video, even after its replacement succeeded", t => {
    const { store, peer, add, queue, raw } = fixture(t);
    const old = add("ordinal", "segment_video", OLD);
    const current = add("target", "segment_video", NEW);
    assert.equal(store.claimById(old.id, old), undefined);
    assert.match(queue().dependency(old) || "", /已由后续作业登记|后续登记接管/);
    assert.ok(peer.claimById(current.id,current));
    peer.markRunning(current.id,"task-current");
    peer.succeed(current.id,{ storageKey: "output" });
    const saved = peer.job(current.id);
    // A late historical update cannot change admission order.
    raw.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run("2099-01-01T00:00:00.000Z",old.id);
    assert.equal(store.claimById(old.id), undefined);
    assert.equal(store.retireSupersededSegmentJobs("drama"),1);
    assert.equal(store.job(old.id)?.status,"canceled");
    assert.equal(store.job(old.id)?.attempt,0);
    assert.match(store.job(old.id)?.attempts_json || "",/SUPERSEDED_SEGMENT_QUEUE:.*后续作业登记/);
    assert.deepEqual(store.job(current.id),saved,"selected terminal receipt untouched");
    assert.equal(store.retireSupersededSegmentJobs("drama"),0,"retirement is idempotent");
    assert.equal(store.listJobs("drama",["queued"]).length,0);
});

test("a second SQLite connection cannot claim a duplicate of an already claimed formal target", t => {
    const { store, peer, add, queue } = fixture(t);
    const original = add("original","segment_prompt",OLD);
    assert.ok(store.claimById(original.id, original));
    const later = add("replacement","segment_prompt",NEW);
    assert.match(queue().dependency(later) || "", /不重复派发/);
    assert.equal(peer.claimById(later.id,later),undefined);
    assert.ok(peer.claimById(add("other","segment_prompt",NEW,{},"clip","ep2").id), "different episode is independent");
    assert.ok(peer.claimById(add("other-clip","segment_prompt",NEW,{},"second").id), "different target is independent");
});

test("queued direct writes or frozen submissions fence fresh siblings and never get retired", t => {
    const { store, peer, add, queue } = fixture(t);
    const direct = add("direct","segment_prompt",OLD,{directWrite:true,recoveryTaskId:"external"});
    const prompt = add("prompt","segment_prompt",NEW);
    assert.equal(store.claimById(direct.id),undefined);
    assert.equal(peer.claimById(prompt.id,prompt),undefined);
    assert.match(queue().dependency(prompt) || "",/不重复派发/);
    const submission = {targetId:"clip",command:{operation:"h3-run",mode:"video",idempotencyKey:"original",projectId:"canvas",nodeId:"h3",segmentId:"canvas-clip"}};
    const prior = add("frozen","segment_video",OLD,{canvasSegmentId:"canvas-clip",videoSubmission:submission});
    const fresh = add("new","segment_video",NEW);
    assert.equal(peer.claimById(fresh.id,fresh),undefined);
    assert.equal(store.retireSupersededSegmentJobs("drama"),0);
    assert.deepEqual(store.job(prior.id),prior);
    assert.deepEqual(store.job(direct.id),direct);
    assert.ok(peer.claimById(prior.id,prior),"original exact request can still reconcile");
    assert.equal(store.claimById(fresh.id),undefined);
});

test("held group receipt fences each member under the SQLite writer lock, but preserves independent clips", t => {
    const { store, peer, add } = fixture(t);
    const submission = {targetId:"head",groupMembers:[{targetId:"head",canvasSegmentId:"h"},{targetId:"tail",canvasSegmentId:"t"}],
        command:{operation:"h3-run",mode:"video",idempotencyKey:"group",projectId:"canvas",nodeId:"h3",segmentId:"h",segmentIds:["h","t"]}};
    const head = add("head-row","segment_video",OLD,{canvasSegmentId:"h",videoSubmission:submission},"head");
    const tail = add("tail-row","segment_video",NEW,{},"tail");
    const independent = add("other","segment_video",NEW,{},"other");
    assert.equal(peer.claimById(tail.id),undefined);
    assert.ok(peer.claimById(independent.id));
    assert.ok(store.claimById(head.id));
    store.markRunning(head.id,"group");
    store.setJobRecovery(head.id,{receiptMissingForTaskId:"group"});
    assert.equal(peer.claimById(tail.id),undefined);
    assert.equal(store.retireSupersededSegmentJobs("drama"),0);
});

test("same-stamp retired row never overwrites the current terminal receipt", t => {
    const { store, peer, add, raw } = fixture(t);
    const old = add("a","segment_video",OLD);
    const current = add("z","segment_video",OLD);
    assert.equal(store.retireSupersededSegmentJobs("drama"),1);
    assert.ok(peer.claimById(current.id));
    peer.succeed(current.id,{ storageKey:"video" });
    raw.prepare("UPDATE drama_pipeline_jobs SET updated_at=? WHERE id=?").run("2099-01-01T00:00:00.000Z",old.id);
    const read = (j: JobRow) => store.jobPayload(j);
    assert.equal(currentSegmentJobs(store.listJobs("drama"),read).get(segmentJobIdentity(current,read(current))!)?.id,current.id);
});

test("same-millisecond duplicate rows settle once; manual pause admission and explicit episode scope are preserved", t => {
    const { store, peer, add } = fixture(t);
    const z = add("z","segment_video",OLD);
    const a = add("a","segment_video",OLD);
    assert.equal(store.claimById(a.id),undefined);
    assert.equal(store.retireSupersededSegmentJobs("drama"),1);
    assert.ok(peer.claimById(z.id));
    store.succeed(z.id,{});
    const rows = store.listJobs("drama");
    const read = (j: JobRow) => store.jobPayload(j);
    assert.equal(currentSegmentJobs(rows,read).get(segmentJobIdentity(z,read(z))!)?.id,z.id);
    store.setStatus("drama","paused","manual");
    const revision = store.get("drama")!.revision;
    const explicit = add("explicit","segment_prompt",OLD,{manualPauseRevision:revision},"manual");
    const sameTarget = add("normal","segment_prompt",NEW,{},"manual");
    const scoped = add("scoped","segment_video",OLD,{episodeRun:{operationId:"manual-episode"}},"scoped");
    add("unscoped","segment_video",NEW,{},"scoped");
    assert.equal(store.retireSupersededSegmentJobs("drama"),0,"no retirement of explicit scopes");
    assert.equal(peer.claimById(sameTarget.id,sameTarget,undefined,revision),undefined);
    assert.ok(peer.claimById(explicit.id,explicit,undefined,revision),"already-authorized one-segment pause admission");
    assert.equal(store.job(scoped.id)?.status,"queued");
    assert.equal(store.get("drama")?.status,"paused");
});

test("same-millisecond winning claim retires the loser before success even without a recovery sweep", t => {
    const { store, peer, add } = fixture(t);
    const old = add("a","segment_video",OLD);
    const current = add("z","segment_video",OLD);
    assert.ok(peer.claimById(current.id));
    peer.succeed(current.id,{storageKey:"video"});
    assert.equal(store.job(old.id)?.status,"canceled");
    assert.equal(store.claimById(old.id),undefined);
    assert.equal(store.retireSupersededSegmentJobs("drama"),0);
});

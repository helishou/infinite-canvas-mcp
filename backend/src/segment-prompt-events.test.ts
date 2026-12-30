import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { markSegmentInputChanged, markSegmentPromptRequested, completeSegmentPromptWrite, promptStatusAfterInputChange, preserveReadyPromptAfterReferenceRecheck } from "./segment-prompt-events.js";
function mem(t: any) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE episode_segment_prompt_states (episode_id TEXT NOT NULL, segment_id TEXT NOT NULL, prompt_status TEXT NOT NULL DEFAULT 'none', prompt_error TEXT, prompt_revision INTEGER NOT NULL DEFAULT 0, input_hash TEXT NOT NULL DEFAULT '', task_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(episode_id,segment_id))");
  t.after(() => db.close());
  return db;
}
const seed = (db: any, seg: string, st: string, rev = 1) => db.prepare("INSERT INTO episode_segment_prompt_states VALUES ('ep',?, ?,NULL,?,'',NULL,'2026-01-01T00:00:00.000Z')").run(seg, st, rev);
const get = (db: any, seg: string) => db.prepare("SELECT prompt_status,prompt_revision FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id=?").get(seg) as any;
test("promptStatusAfterInputChange ready/stale to stale failed keep else none", () => {
  assert.equal(promptStatusAfterInputChange("ready"), "stale");
  assert.equal(promptStatusAfterInputChange("failed"), "failed");
  assert.equal(promptStatusAfterInputChange("running"), "none");
});
test("shot change only this segment stale others unchanged", (t) => {
  const db = mem(t); seed(db, "A", "ready"); seed(db, "B", "ready"); seed(db, "C", "failed");
  markSegmentInputChanged(db, "ep", "A");
  assert.equal(get(db, "A").prompt_status, "stale");
  assert.equal(get(db, "B").prompt_status, "ready");
  assert.equal(get(db, "C").prompt_status, "failed");
});
test("CAS late result discarded", (t) => {
  const db = mem(t); seed(db, "A", "queued", 1);
  const rev = markSegmentPromptRequested(db, "ep", "A", "task-1");
  assert.equal(rev, 2);
  assert.equal(completeSegmentPromptWrite(db, "ep", "A", { expectedRevision: 1, ok: true }), false);
  assert.equal(get(db, "A").prompt_status, "queued");
  assert.equal(completeSegmentPromptWrite(db, "ep", "A", { expectedRevision: 2, ok: true }), true);
  assert.equal(get(db, "A").prompt_status, "ready");
});

test("input edit and manual save invalidate earlier write revision", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE episode_segment_prompt_states(episode_id TEXT,segment_id TEXT,prompt_status TEXT,prompt_error TEXT,prompt_revision INTEGER,input_hash TEXT,task_id TEXT,updated_at TEXT,PRIMARY KEY(episode_id,segment_id))`);
  const first = markSegmentPromptRequested(db,"ep","s","old");
  markSegmentInputChanged(db,"ep","s");
  assert.equal(completeSegmentPromptWrite(db,"ep","s",{expectedRevision:first,ok:true,taskId:"old"}), false);
  db.close();
});

test("verified structural repair preserves ready only, invalidates late results and never promotes stale or failed text",t=>{
    const db=mem(t);
    seed(db,"ready","ready",5);seed(db,"stale","stale",4);seed(db,"failed","failed",4);seed(db,"running","running",4);
    assert.equal(preserveReadyPromptAfterReferenceRecheck(db,"ep","ready"),true);
    assert.equal(get(db,"ready").prompt_status,"ready");
    assert.equal(get(db,"ready").prompt_revision,6);
    assert.equal(completeSegmentPromptWrite(db,"ep","ready",{expectedRevision:5,ok:false}),false);
    for(const id of ["stale","failed","running","none"])assert.equal(preserveReadyPromptAfterReferenceRecheck(db,"ep",id),false);
    assert.equal(get(db,"stale").prompt_status,"stale");
    assert.equal(get(db,"failed").prompt_status,"failed");
});

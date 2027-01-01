import assert from "node:assert/strict";
import test from "node:test";
import { studioQueueMatches, studioQueueProjection, unlistedStudioFailures, type StudioQueueRowIdentity as Row } from "./studio-queue-projection";
import { pipelineRecoveryItems, studioBulkRetryTargets } from "./studio-inbox-retry";

const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, episodeId: "E1", segmentId: "S", isSegment: true, stage: "video", status: "failed", ...extra });
const failureIds = (input: readonly Row[]) => studioQueueProjection(input).filter(r => studioQueueMatches(r,"failed")).map(r => r.id);

test("same receipt or identity-less state projected twice is a single failure, with distinct real jobs and episode/operation scopes intact", () => {
    const rows = [row("log-physical", { logOnly: true, segmentId: "physical", titleTargetId: "S", runtimeTaskId: "task1" }),
        row("state", { logOnly: true }), row("job", { jobId: "J", runtimeTaskId: "task1" }),
        row("alias", { jobId: "J", runtimeTaskId: "task1" }), row("other-job", { jobId: "J2", runtimeTaskId: "task2" }),
        row("prompt", { jobId: "P", stage: "prompts" }), row("other-ep", { jobId: "E", episodeId: "E2" }),
        row("state-only", { logOnly: true, segmentId: "other" }), row("state-only-log", { logOnly: true, segmentId: "other" })];
    assert.deepEqual(failureIds(rows), ["job", "other-job", "prompt", "other-ep", "state-only"]);
});

test("actual nonfailed operation wins over identical historical failure; distinct receipts stay independent", () => {
    const active = row("job", { jobId: "J", runtimeTaskId: "T", status: "running" });
    assert.deepEqual(failureIds([row("old", { logOnly: true, runtimeTaskId: "T" }), active]), []);
    assert.deepEqual(failureIds([row("other-receipt", { logOnly: true, runtimeTaskId: "T2" }), active]), ["other-receipt"]);
    const rows = studioQueueProjection([active, row("wait", { stage: "prompts", status: "queued" }), row("fail"), row("done", { status: "succeeded" })]);
    assert.deepEqual(rows.filter(r => studioQueueMatches(r,"active")).map(r => r.id), ["job","wait"]);
});

test("batch aggregate is retained in history, but its represented failure is never counted twice", () => {
    const child = row("child", { jobId: "J", runtimeTaskId: "task1" });
    const batch = (id: string, extra: Partial<Row> = {}): Row => ({id, episodeId: "E1", status: "failed", error: "segment:S: failed", batchTargetIds:["segment:S"], batchSubmitted:[{ id: "segment:S", taskId: "task1", status: "failed" }], ...extra});
    const rows = studioQueueProjection([child, batch("aggregate"), batch("unsubmitted", { batchTargetIds: ["segment:S","segment:T"] }), batch("independent", { error: "writeback failed" }), batch("foreign",{episodeId:"E2"})]);
    assert.deepEqual(rows.filter(r=>studioQueueMatches(r,"all")).map(r=>r.id), ["child", "aggregate", "unsubmitted", "independent", "foreign"]);
    assert.deepEqual(rows.filter(r=>studioQueueMatches(r,"failed")).map(r=>r.id), ["child", "unsubmitted", "independent", "foreign"]);
});

test("omitted whole-project failures and executable retries are separate from visible row count", () => {
    const input = { ok:true, jobs:[{ id:"J", stage:"script", status:"failed", episodeId:"E1", retryVersion:"rv" }], jobCounts:{running:0, queued:0, succeeded:0, failed:5,retryableFailed:4} };
    const recovery = pipelineRecoveryItems(input,[{id:"E1",no:1,title:"剧本"}]);
    const rows = studioQueueProjection([row("pipeline:J",{jobId:"J"}),row("state",{segmentId:"other",logOnly:true})]);
    const visible = rows.filter(r=>studioQueueMatches(r,"failed"));
    assert.equal(visible.length,2);
    assert.equal(unlistedStudioFailures(input.jobCounts.failed,visible),4);
    assert.deepEqual([...studioBulkRetryTargets(recovery).keys()],["J"]);
    assert.equal(unlistedStudioFailures(0,visible),0);
});

test("historical workflow verification failure appears only in the active waiting queue", () => {
    const item = row("verification", { status:"failed", waitKind:"verification", jobId:"J" });
    assert.equal(studioQueueMatches(item,"active"),true);
    assert.equal(studioQueueMatches(item,"failed"),false);
    assert.equal(studioQueueMatches(item,"all"),true);
});

test("superseded failed jobs remain in all history but not in current failure or retry count",()=>{
    const rows=studioQueueProjection([row("old",{jobId:"old",historicalSegmentJob:true}),row("current",{jobId:"current",status:"succeeded"}),row("other",{jobId:"other",episodeId:"E2"})]);
    assert.deepEqual(rows.filter(r=>studioQueueMatches(r,"failed")).map(r=>r.id),["other"]);
    assert.equal(rows.length,3);
});

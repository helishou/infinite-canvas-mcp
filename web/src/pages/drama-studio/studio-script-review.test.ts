import assert from "node:assert/strict";
import test from "node:test";
import { matchesScriptReview, pendingScriptReviews, rescriptPollResult, scriptReviewTarget } from "./studio-script-review";
import { pipelineRecoveryItems } from "./studio-inbox-retry";
import { studioQueueMatches } from "./studio-queue-projection";

const target = { episodeId: "ep-1", jobId: "script-1", operationId: "proposal-1" };
const job = { episodeId: target.episodeId, stage: "script", kind: "script", id: target.jobId,
    manualRescriptId: "admission-1", status: "awaiting_review", scriptProposalReview: { operationId: target.operationId } };
const inbox = { kind: "script_proposal_review", severity: "info", ...target };

test("a parked script review is recovered after reload from the exact durable status or inbox identity", () => {
    assert.deepEqual(pendingScriptReviews({ ok: true, jobs: [job], inbox: [inbox] }), [target]);
    assert.deepEqual(pendingScriptReviews({ ok: true, jobs: [], inbox: [inbox] }), [target]);
    assert.deepEqual(pendingScriptReviews({ ok: true, jobs: [{ ...job, status: "succeeded" }], inbox: [inbox] }), []);
    assert.deepEqual(pendingScriptReviews({ ok: true, jobs: [{ ...job, scriptProposalReview: { operationId: "proposal-2" } }], inbox: [inbox] }), [{ ...target, operationId: "proposal-2" }]);
    assert.equal(scriptReviewTarget({ ...job, scriptProposalReview: {} }), undefined);
    assert.equal(scriptReviewTarget({ ...job, stage: "video" }), undefined);
});

test("only the viewed episode, job and operation may be acted on", () => {
    assert.equal(matchesScriptReview(target, target), true);
    for (const key of ["episodeId", "jobId", "operationId"] as const) assert.equal(matchesScriptReview(target, { ...target, [key]: "other" }), false);
});

test("script proposal review stops polling but is neither a successful split nor retryable failure", () => {
    assert.equal(rescriptPollResult(job, "admission-1"), "review");
    assert.equal(rescriptPollResult({ ...job, status: "succeeded" }, "admission-1"), "done");
    assert.equal(rescriptPollResult({ ...job, status: "succeeded", manualRescriptId: undefined }, "admission-1"), "ended",
        "an already resolved candidate restoring the previous successful split must not report new split completion");
    assert.equal(rescriptPollResult(job, "different-admission"), "ended");
    assert.equal(rescriptPollResult({ ...job, status: "queued" }, "admission-1"), undefined);
    assert.equal(rescriptPollResult({ ...job, status: "running" }, "admission-1"), undefined);
    assert.equal(rescriptPollResult({ ...job, status: "failed" }, "admission-1"), undefined);
    assert.equal(rescriptPollResult({ ...job, status: "canceled" }, "admission-1"), "ended");
    assert.equal(rescriptPollResult(undefined, "admission-1"), "ended");
    assert.equal(rescriptPollResult({ ...job, status: "succeeded", manualRescriptId: undefined }), "done", "legacy backend remains compatible");
    assert.deepEqual(pipelineRecoveryItems({ ok: true, jobs: [job], inbox: [inbox] }, []), []);
    assert.equal(studioQueueMatches(job, "failed"), false);
    assert.equal(studioQueueMatches(job, "active"), false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { projectEpisodeReadiness, reviewProjection, reviewSegmentFingerprint } from "./episode-readiness.js";
import type { PromptInput } from "./prompt-input.js";

const input = (n: number, ready = true): PromptInput => ({ projectId: "p", nodeId: "node", clipId: "clip-" + n,
    hasSavedPrompt: ready, activeWriter: !ready, promptStatus: ready ? "ready" : "running",
    contentFingerprint: "fingerprint-" + n, issue: ready ? null : { code: "SEGMENT_PROMPT_EMPTY", message: "空" } });

test("fanout is not readiness: 8/15, exact numbers, engine-independent finish, no fictitious empty approval", () => {
    const inputs = new Map(Array.from({length: 15}, (_, i) => ["s" + i, input(i, i < 8)] as const));
    const options = { mode: "every", sampleMode: false, episodeNumber: 5, sampleApproved: false, hasQueuedVideo: true };
    const partial = reviewProjection(projectEpisodeReadiness("ep", inputs), options);
    assert.equal(partial.total, 15);
    assert.equal(partial.counts.ready, 8);
    assert.equal(partial.counts.writing, 7);
    assert.equal(partial.review.action, "none");
    assert.deepEqual(partial.segments.filter(s => s.promptState !== "ready").map(s => s.number), [9,10,11,12,13,14,15]);
    for (let i=8; i<15; i++) inputs.set("s"+i, input(i));
    const finished = reviewProjection(projectEpisodeReadiness("ep", inputs), options);
    assert.equal(finished.review.action, "approve_content");
    assert.equal(finished.counts.ready, 15);
    assert.equal(projectEpisodeReadiness("ep", new Map()).ready, false);
    assert.equal(projectEpisodeReadiness("ep", undefined).ready, false);
    inputs.set("s14", {...input(14), contentFingerprint: undefined});
    assert.equal(projectEpisodeReadiness("ep", inputs).counts.unverifiable, 1);
});

test("content hash ignores runtime, signed reference refresh and unrelated shot edits, tracks actual prompt, shot and references", () => {
    const segment = { id:"s1", shot_ids:["shot-a"] };
    const source = { shots:[{id:"shot-a", visual:"A", utterance_refs:["u"]},{id:"shot-b",visual:"B"}], utterances:[{id:"u",text:"one"}] };
    const target = { projectId:"p",nodeId:"n",segmentId:"c",clip:{ prompt:"body", referenceBindings:[{id:"ref",storageKey:"image:x",url:"https://example.invalid/?token=one"}]} };
    const hash = reviewSegmentFingerprint(source, segment,target);
    const newTarget = structuredClone(target) as any;
    newTarget.clip.referenceBindings[0].url = "https://example.invalid/?token=two";
    newTarget.clip.progress = 12; newTarget.clip.resultStorageKey = "video:out";
    newTarget.clip.tailFrameAnchor = {storageKey:"image:derived",sourceStorageKey:"video:previous",capturedAt:123};
    source.shots[1].visual = "changed unrelated";
    assert.equal(reviewSegmentFingerprint(source,segment,newTarget),hash);
    newTarget.clip.referenceBindings[0].storageKey = "image:y";
    assert.notEqual(reviewSegmentFingerprint(source,segment,newTarget),hash);
    source.utterances[0].text = "changed dialogue";
    assert.notEqual(reviewSegmentFingerprint(source,segment,target),hash);
});

test("sample needs selected rendered version, never fanout success", () => {
    const readiness = projectEpisodeReadiness("ep", new Map([["s",input(1)]]));
    const options = {mode:"sample",sampleMode:true,episodeNumber:1,sampleApproved:false,hasQueuedVideo:true};
    assert.equal(reviewProjection(readiness,options).review.action,"none");
    assert.equal(reviewProjection(readiness,{...options,sampleFingerprint:"render"}).review.action,"approve_sample");
});

test("saved prompt with over-limit formal pictures cannot be approved or dispatch as ready", () => {
    const blocked = {...input(0), issue:{code:"REFERENCE_BINDINGS_OVER_LIMIT",message:"11 张参考图超过 9 张上限"}};
    const readiness=projectEpisodeReadiness("ep", new Map([["s",blocked]]));
    assert.equal(readiness.ready,false);
    assert.equal(readiness.segments[0].issues[0].severity,"blocking");
    const projected=reviewProjection(readiness,{mode:"every",sampleMode:false,episodeNumber:2,sampleApproved:false,hasQueuedVideo:true});
    assert.equal(projected.review.action,"none");
    assert.deepEqual(projected.review.blockingSegmentIds,["s"]);
});

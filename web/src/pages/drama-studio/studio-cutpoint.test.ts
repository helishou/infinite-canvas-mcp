import test from "node:test";
import assert from "node:assert/strict";
import { cutPlan, cutReceipt, cutpointTakeIdentity, recordedCutpointDecision, selectedCutVideo, type CutEvidenceRow } from "./studio-cutpoint";
const left = { nodeId: "one", id: "1", storageKey: "video:A" };
const right = { nodeId: "two", id: "1", storageKey: "video:B", generationLogId: "logB" };
const make = (): CutEvidenceRow => ({ nodeId: "two", segmentId: "1", targetId: "B",
    video: { actual: { storageKey: right.storageKey }, submitted: { generationLogId: "logB", references: [
        { usage: "storyboard", storageKey: "image:not-a-tail" }, { usage: "continuity_reference", storageKey: "image:sent" }] } },
    tailContinuity: { state: "matching_archive", source: { nodeId: "one", segmentId: "1" }, expected: { video: "video:A" }, outputVideo: "video:B" } });

test("reads only the selected take's submitted reference even if the draft has changed", () => {
    const row = make();
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state: "matching_archive", frames: ["image:sent"] });
    delete row.tailContinuity;
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state: "unverified", frames: ["image:sent"] });
});
test("same segment ID on another node, another target, video, or generation cannot supply a receipt", () => {
    const row = make();
    for (const [candidate, target] of [[left, "B"], [{ ...right, storageKey:"video:C" }, "B"], [right, "C"],
        [{ ...right, generationLogId:"old" }, "B"], [undefined, "B"]] as const)
        assert.deepEqual(cutReceipt(row, left, candidate, target), { state:"unverified", frames:[] });
    for (const from of [undefined, { ...left, storageKey:"video:old" }, { ...left, id:"retired" }])
        assert.deepEqual(cutReceipt(row, from, right, "B"), { state:"unverified", frames:["image:sent"] });
});
test("failed or missing receipt differs from a receipt explicitly containing no continuity image", () => {
    const row = make();
    row.video!.submitted!.references = [{ usage: "opening", storageKey: "image:keyframe" }];
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state:"not_submitted", frames:[] });
    row.video!.submitted = null;
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state:"unverified", frames:[] });
});
test("multiple or incomplete receipt images do not prove a matching tail", () => {
    const row = make();
    row.video!.submitted!.references.push({ usage: "continuity_reference", storageKey:"image:another" });
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state:"unverified", frames:["image:sent","image:another"] });
    row.video!.submitted!.references = [{ usage: "continuity_reference", storageKey:null }];
    assert.deepEqual(cutReceipt(row, left, right, "B"), { state:"unverified", frames:[] });
});
test("edit intent comes from the actual outgoing and incoming shots, independently of generation mode", () => {
    const source = { segments:[{ id:"A", shot_ids:["1","2"] },{ id:"B",shot_ids:["3"] },{ id:"C",shot_ids:["4"] }],
        shots:[{ id:"3",scene_id:"room",transition:"cut" },{ id:"4",scene_id:"garden",transition:"fadeblack" },
            { id:"1",scene_id:"garden" },{ id:"2",scene_id:"room" }] };
    const edges = [{ from:"A",to:"B",tailFrame:true },{ from:"B",to:"C",motionContext:false,tailFrame:false }];
    assert.deepEqual(cutPlan(source, edges, 0), { mode:"soft", crossScene:false, transition:"cut" });
    assert.deepEqual(cutPlan(source, edges, 1), { mode:"off", crossScene:true, transition:"fadeblack" });
    assert.deepEqual(cutPlan({segments:[{id:"A"},{id:"B"}]}, [], 0), {mode:"unknown",crossScene:false,transition:""});
});
test("legacy shot links and alternate continuity modes are not classified as a hard cut", () => {
    const source = { segments:[{ id:"A" },{ id:"B" }], shots:[{ id:"s1",segment_id:"A",scene_id:"ROOM" },{ id:"s2",segment_id:"B",scene_id:"PARK" }] };
    for (const [key, mode] of [["videoContinuation","video"],["motionContext","motion"]])
        assert.deepEqual(cutPlan(source, [{ from:"A",to:"B",[key]:true }], 0), { mode, crossScene:true, transition:"" });
});

test("history or an unbound preview cannot occupy a selected frame", () => {
    assert.equal(selectedCutVideo(right), undefined);
    assert.equal(selectedCutVideo({ ...right, selectedStorageKey: "" }), undefined);
    assert.equal(selectedCutVideo({ ...right, selectedStorageKey: "video:old" }), undefined);
    assert.equal(selectedCutVideo({ ...right, selectedStorageKey: right.storageKey })?.id, right.id);
});

test("a human decision applies only to the exact ordered pair of adopted takes", () => {
    const a = cutpointTakeIdentity("A", left)!;
    const b = cutpointTakeIdentity("B", right)!;
    const reviews = [{ left: a, right: b, decision: "revise" }];
    assert.equal(recordedCutpointDecision(reviews, a, b), "revise");
    assert.equal(recordedCutpointDecision(reviews, b, a), undefined);
    assert.equal(recordedCutpointDecision(reviews, {...a, targetId:"X"}, b), undefined);
    assert.equal(recordedCutpointDecision(reviews, {...a, storageKey:"video:older-A"}, b), undefined);
    assert.equal(recordedCutpointDecision(reviews, a, {...b, generationLogId:"another-log"}), undefined);
    assert.equal(recordedCutpointDecision(reviews, a, undefined), undefined);
    assert.equal(recordedCutpointDecision([{ ...reviews[0], decision:"typo" }], a, b), undefined);
});

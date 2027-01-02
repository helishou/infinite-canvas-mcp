import assert from "node:assert/strict";
import test from "node:test";
import { confirmedStudioSlot, studioAppendPicturesOp, studioDisabledReferenceIds, studioReferencePolicyOp, studioEditFailure, studioReferenceSlotOp, type StudioReferenceEditBase } from "./studio-clip-edit";
import { assertStudioPromptBaseline, StudioPromptConflict } from "./studio-segment-prompt-writeback";

const scene = { id: "slot", role: "scene", mediaType: "image", usage: "reference", storageKey: "image:original",
    sourceNodeId: "scene-node", resultSelectionPolicy: { mode: "node_selection" }, assetId: "scene" };
const other = { id: "sibling", storageKey: "image:original", role: "other", assetId: "manual-other" };
const group = { ...scene, id: "group-slot", groupId: "person", subjectId: "P", role: "character" };
const frame = { ...scene, id: "frame", role: "storyboard" };
const base: StudioReferenceEditBase = {
    targetId: "source", nodeId: "node", canvasSegmentId: "clip", canvasId: "canvas", revision: 7, productionRevision: 4,
    order: ["group-slot", "slot", "frame", "sibling"],
    stored: [scene, other, frame, group], policy: { additions: [other], disabled: ["sibling", "hidden"] },
};
test("a Studio replacement retains slot identity, purpose, ordering and siblings without reviving the old source", () => {
    const picture = { storageKey: "image:new", label: "New scene", url: "/media/new" };
    const op = studioReferenceSlotOp(base, "slot", picture);
    assert.equal(op.type, "set_segment_reference_policy");
    if (op.type !== "set_segment_reference_policy") throw new Error("invalid operation");
    assert.deepEqual(op.canvasEdit, { projectId: "canvas", nodeId: "node", segmentId: "clip", expectedCanvasRevision: 7 });
    assert.equal(op.segmentId, base.targetId);
    assert.deepEqual(op.order, base.order);
    assert.deepEqual(op.additions?.[0], other);
    const replaced = op.additions?.[1];
    assert.equal(replaced?.id, scene.id);
    assert.equal(replaced?.role, scene.role);
    assert.equal(replaced?.mediaBinding, "fixed_archive");
    assert.equal(replaced?.sourceNodeId, undefined);
    assert.equal(replaced?.resultSelectionPolicy, undefined);
    assert.equal(replaced?.storageKey, picture.storageKey);
    assert.deepEqual(op.excluded, [scene]);
    assert.deepEqual(op.disabled, ["sibling", "hidden"]);
});
test("remove deletes this use only; stale, duplicate, non-image and derived-only IDs cannot masquerade as a successful delete", () => {
    const op = studioReferenceSlotOp(base, "slot");
    assert.equal(op.type, "set_segment_reference_policy");
    if (op.type !== "set_segment_reference_policy") throw new Error("invalid operation");
    assert.deepEqual(op.order, ["group-slot", "frame", "sibling"]);
    assert.deepEqual(op.excluded, [scene]);
    assert.deepEqual(op.additions, [other]);
    for (const id of ["missing", "group-slot", "frame"]) assert.throws(() => studioReferenceSlotOp(base, id));
    assert.throws(() => studioReferenceSlotOp({ ...base, stored: [...base.stored, scene] }, "slot"));
    assert.throws(() => studioReferenceSlotOp({ ...base, stored: [{ ...scene, mediaType: "audio" }] }, "slot"));
    assert.throws(() => studioReferenceSlotOp(base, "slot", { storageKey: "", label: "remote URL only", url: "/anything" }));
});
test("server 409 and authored citation errors preserve actionable detail; an uncertain write is not reported as a rejection", () => {
    assert.match(studioEditFailure({ status: 409, details: { code: "REVISION_CONFLICT", error: "制作稿已变化" } }), /制作稿已变化.*核对/);
    const detail = "CLIP_PICTURE_CONFLICT: <Picture 2> 仍被角色 A 引用";
    assert.equal(studioEditFailure({ status: 400, message: "HTTP 400", details: { diagnostics: [{ message: detail }] } }), detail);
    assert.match(studioEditFailure({ status: 0, message: "network" }), /未确认保存结果/);
});
test("manual prompt compare uses the observed text, including empty and whitespace, and returns the exact latest text on conflict", () => {
    assert.doesNotThrow(() => assertStudioPromptBaseline("", ""));
    assert.doesNotThrow(() => assertStudioPromptBaseline("original\n", "original\n"));
    for (const base of [undefined, "", "latest\n", "old"]) {
        assert.throws(() => assertStudioPromptBaseline(base, "latest"), err => err instanceof StudioPromptConflict && err.current === "latest");
    }
});


test("an absent source row, a stale receipt, or a missing tombstone is not a confirmed removal", () => {
    for (const receipt of [undefined, {}, { draft: { director: { source: { segments: [] } } } }])
        assert.equal(confirmedStudioSlot(receipt, base, scene.id), false);
    const receipt = (policy: Record<string, unknown>) => ({ draft: { director: { source: { segments: [{ id: base.targetId, referenceOverrides: policy }] } } } });
    assert.equal(confirmedStudioSlot(receipt({ mode: "manual", order: [], additions: [] }), base, scene.id), false);
    assert.equal(confirmedStudioSlot(receipt({ mode: "manual", order: [], excluded: [scene] }), base, scene.id), true);
    assert.throws(() => studioReferenceSlotOp({ ...base, stored: [scene, { ...scene, id: "other-slot" }] }, scene.id), /多个槽位/);
});


test("Studio append/restore/reorder/toggle/replacement/removal send a single addressed reference edit, regardless of the prompt draft", () => {
    const snapshot = { ...base, referenceBaseline: "a".repeat(64) };
    const picture = { storageKey: "image:extra", url: "/extra", label: "候选" };
    const append = studioAppendPicturesOp(snapshot, [picture]);
    const restore = studioReferencePolicyOp(snapshot, { mode: "auto" });
    const order = studioReferencePolicyOp(snapshot, { mode: "manual", order: [...base.order].reverse(), disabled: ["hidden"] });
    for (const op of [append, restore, order, studioReferenceSlotOp(snapshot, scene.id), studioReferenceSlotOp(snapshot, scene.id, picture)]) {
        assert.equal(op.type, "set_segment_reference_policy");
        if (op.type !== "set_segment_reference_policy") throw new Error("unexpected op");
        assert.equal(op.referenceBaseline, snapshot.referenceBaseline);
        assert.equal(op.segmentId, snapshot.targetId);
        assert.deepEqual(op.canvasEdit, { projectId: base.canvasId, nodeId: base.nodeId, segmentId: base.canvasSegmentId, expectedCanvasRevision: base.revision });
        assert.equal("prompt" in op, false);
    }
    assert.equal(append.mode, undefined);
    assert.equal(append.order, undefined);
    assert.equal(append.disabled, undefined);
    assert.equal(append.additionsMode, "append");
    assert.deepEqual(append.additions?.map(item => item.storageKey), [picture.storageKey]);
    assert.equal(restore.order, undefined);
    assert.equal(restore.additions, undefined);
    assert.throws(() => studioAppendPicturesOp(snapshot, [{ ...picture, storageKey: "" }]), /入库/);
});


test("moving or toggling one reference doesn't re-enable a temporarily unprojected subject", () => {
    assert.deepEqual(studioDisabledReferenceIds({ disabled: ["hidden", "shown"] }, [
        { id: "shown", enabled: false }, { id: "another", enabled: false }, { id: "outfit", groupId: "G", enabled: false },
    ]), ["hidden", "shown", "another"]);
});

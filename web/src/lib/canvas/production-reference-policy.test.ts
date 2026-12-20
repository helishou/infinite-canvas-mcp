import assert from "node:assert/strict";
import test from "node:test";
import { sourceReferenceListEdit } from "./production-reference-policy";

const scene = { id: "scene", assetId: "asset", storageKey: "image:scene", role: "scene", mediaType: "image" };
const manual = { ...scene, id: "manual", assetId: "prop", role: "prop" };
const outfit = { id: "group-slot" };
const clip = { referenceBindings: [scene, manual] };

test("sorting and toggling do not turn a derived image into an authored addition; retained group IDs stay disabled", () => {
    const prior = { additions: [manual], disabled: [outfit.id] };
    assert.deepEqual(sourceReferenceListEdit(clip, prior, [manual, { ...scene, enabled: false }]), { disabled: [outfit.id, scene.id] });
    assert.deepEqual(prior.additions, [manual]);
    assert.deepEqual(sourceReferenceListEdit(clip, {}, [scene, manual, { ...manual, id: "group-snapshot", groupId: "g" }]), { disabled: [] });
});

test("additions, replacement and removal retain only the intended manual override and scoped tombstone", () => {
    const add = { ...scene, id: "new", role: "blocking" };
    const prior = { additions: [manual] };
    const added = sourceReferenceListEdit(clip, prior, [scene, add, manual]);
    assert.deepEqual(added.additions, [manual, add]);
    assert.equal(added.excluded, undefined);
    assert.deepEqual(sourceReferenceListEdit(clip, prior, [scene], [manual]).additions, []);
    const replaced = { ...scene, storageKey: "image:replacement" };
    const replacement = sourceReferenceListEdit(clip, prior, [replaced, manual]);
    assert.deepEqual(replacement.additions, [manual, replaced]);
    assert.deepEqual(replacement.excluded, [scene]);
    assert.deepEqual(sourceReferenceListEdit(clip, prior, [manual], [scene]).additions, [manual]);
});

test("same-media source or descriptive edits override the slot without excluding its current use", () => {
    const change = { ...scene, sourceNodeId: "other", resultSelectionPolicy: { mode: "latest_success" } };
    const patched = sourceReferenceListEdit(clip, { additions: [manual] }, [manual, change]);
    assert.deepEqual(patched.additions, [manual, change]);
    assert.equal(patched.excluded, undefined);
});

import assert from "node:assert/strict";
import test from "node:test";
import { characterGroupBindings } from "../../../../../canvas-agent/src/canvas/reference-contract";
import { ordinaryReferenceEditChanged } from "./h3-reference-policy";

const scene = { id: "scene", assetId: "asset", storageKey: "image:scene", role: "scene", mediaType: "image" };
const manual = { ...scene, id: "manual", assetId: "prop", role: "prop" };
const group = { id: "g", characterNodeId: "person", outfits: [{ id: "day", name: "day", storageKey: "image:day", url: "/day" }] };
const [outfit] = characterGroupBindings(group);
const clip = { referenceBindings: [scene, manual], referenceOrder: [outfit.id, scene.id, manual.id], h3CharacterGroups: { g: group } };

test("order around a live group is a production edit even when ordinary rows are unchanged", () => {
    assert.equal(ordinaryReferenceEditChanged(clip, { ...clip, referenceOrder: [scene.id, outfit.id, manual.id] }), true);
    assert.equal(ordinaryReferenceEditChanged(clip, { ...clip, referenceBindings: [{ ...scene, ordinal: 9, url: "/refreshed" }, manual] }), false);
});

test("a change of source, selected result or Subject at the same pixels is an edit", () => {
    for (const change of [{ sourceNodeId: "other" }, { resultSelectionPolicy: { mode: "selected_result", resultId: "v2" } },
        { subjectId: "role" }, { pictureBindingId: "look" }, { retentionLevel: "weak_reference" }]) {
        const next = { ...scene, ...change };
        assert.equal(ordinaryReferenceEditChanged(clip, { ...clip, referenceBindings: [next, manual] }), true);
    }
});

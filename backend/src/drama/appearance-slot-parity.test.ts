import assert from "node:assert/strict";
import test from "node:test";
import { authoredPromptForWrite, characterGroupBindings, compileReferenceSubmission, resolveCharacterGroupBindings, type ReferenceBinding } from "@basketikun/canvas-agent/reference-contract";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import { dedupeReferenceSlotRows } from "./clip-inputs.js";
import { studioClipReferences } from "../../../web/src/pages/drama-studio/studio-clip-references.js";

const key = "image:one-still";
const node = { id: "actor", type: "character", metadata: { characterName: "Actor", characterAssetId: "actor-asset",
    characterImages: [{ storageKey: key, url: "/still", outfit: "Coat", role: "character_turnaround" }] } };
const group = { id: "wardrobe", characterName: "Actor", characterAssetId: "actor-asset", characterNodeId: "actor", subjectId: "wearer",
    outfits: [{ id: "coat", name: "Coat", storageKey: key, url: "/still", role: "character_turnaround", picturePurpose: ["clothing"], pictureBindingId: "coat-pic" }] };
const [coat] = characterGroupBindings(group);
const ref = (id: string, role: string, usage: string, subjectId?: string) =>
    ({ id, assetId: id, storageKey: key, mediaType: "image", enabled: true, label: id, role, usage, subjectId });
const distinct = [ref("start", "character_identity", "first_frame", "wearer"), ref("room", "scene", "reference", "room-entity"),
    ref("end", "keyframe", "last_frame"), ref("board", "storyboard", "reference"), ref("prop", "prop", "reference", "prop-entity")];
const face = { ...ref("face", "character_identity", "reference", "wearer"), storageKey: "image:face", label: "Actor" };
const prompt = "summary:\n{{subject:wearer}} wears {{picture:coat-pic}}; face {{picture:face}}; set {{picture:room}}; open {{picture:start}}; close {{picture:end}}; board {{picture:board}}; prop {{picture:prop}}.";
const project = { nodes: [node] };

test("save, Studio preview and dispatch retain the same Picture and Subject uses when a frame and appearance share an archive", () => {
    const rows = [...distinct, face, coat];
    const saved = dedupeReferenceSlotRows(rows);
    assert.deepEqual(saved, rows, "shared-asset writeback must not remove or reorder distinct authored uses");
    for (const referenceBindings of [rows, saved]) {
        const segment = { id: "seg", taskMode: "ref2va", prompt, h3CharacterGroups: { wardrobe: group }, referenceBindings,
            referenceOrder: rows.map(r => r.id), productionClipProjection: { targetId: "SEG" } };
        const authored = compileReferenceSubmission(project, segment, { strictAuthoredReferences: true });
        const text = authoredPromptForWrite(authored);
        const preview = studioClipReferences(project, { ...segment, prompt: text });
        const { compilation: submitted } = compileH3Submission(project, { ...segment, prompt: text } as any, "ref2va");
        const expected = ["board", "start", "room", "end", "prop", "face", coat.id];
        assert.deepEqual(authored.references.map(r => r.id), expected);
        assert.deepEqual(submitted.references.map(r => r.id), expected);
        assert.deepEqual(preview.authoredOrdinals, Object.fromEntries(expected.map((id, i) => [id, i + 1])));
        assert.deepEqual(submitted.subjectMap.map(r => [r.id, r.pictures]), [["room-entity", [3]], ["prop-entity", [5]], ["wearer", [6, 7]]]);
        assert.equal(text, "summary:\n<Subject 3> wears <Picture 7>; face <Picture 6>; set <Picture 3>; open <Picture 2>; close <Picture 4>; board <Picture 1>; prop <Picture 5>.");
        assert.equal(submitted.compiledPrompt, text);
        assert.deepEqual(submitted.issues.filter(r => r.severity === "error"), []);
    }
});

test("either snapshot order collapses only the matching wearer while keeping explicit archive/disabled choices", () => {
    const snapshot = { ...ref("independent", "character_identity", "reference", "wearer"), pictureBindingId: "coat-pic" };
    const fixed = { ...snapshot, id: "pin", mediaBinding: "fixed_archive" };
    const off = { ...snapshot, id: "off", enabled: false };
    const other = { ...snapshot, id: "borrower", subjectId: "other-wearer", pictureBindingId: undefined };
    const stale = { ...snapshot, id: "selected", resultSelectionPolicy: { mode: "selected_result", resultId: "another-result" } };
    for (const twins of [[snapshot, coat], [coat, snapshot]]) {
        const rows = [fixed, ...twins, off, other, stale];
        const expected = ["pin", coat.id, "off", "borrower", "selected"];
        assert.deepEqual(dedupeReferenceSlotRows(rows).map(r => r.id), expected);
        const resolved = resolveCharacterGroupBindings(rows as ReferenceBinding[], { h3CharacterGroups: { wardrobe: group } });
        assert.deepEqual(resolved.map(r => r.id), expected);
        assert.equal(resolved.find(r => r.id === "off")?.enabled, false);
        assert.equal(resolved[0].mediaBinding, "fixed_archive");
    }
});

test("an ownerless snapshot cannot pick between two people who share a wardrobe photo", () => {
    const other = { ...group, id: "borrowed", subjectId: "other-wearer" };
    const [borrowed] = characterGroupBindings(other);
    const standalone = ref("standalone", "character_identity", "reference");
    for (const rows of [[coat, standalone, borrowed], [standalone, borrowed, coat], [borrowed, coat, standalone]]) {
        const expected = rows.map(row => row.id);
        assert.deepEqual(dedupeReferenceSlotRows(rows).map(r => r.id), expected);
        assert.deepEqual(resolveCharacterGroupBindings(rows as ReferenceBinding[], { h3CharacterGroups: { group, other } }).map(r => r.id), expected);
    }
});

import assert from "node:assert/strict";
import test from "node:test";
import { compileReferenceSubmission } from "./reference-contract.js";

const image = (id: string, role: string, subjectId?: string) => ({
    id, subjectId, role, assetId: id, label: id, usage: "reference", mediaType: "image",
    enabled: true, tags: [], storageKey: "image:" + id, pictureBindingId: "formal:" + id,
});
const refs = [image("riverbed", "scene", "river-id"), { ...image("opening", "keyframe"), usage: "first_frame" },
    image("male", "character_identity", "male-id"), image("costume", "character_turnaround", "woman-id")];
const choice = { subjectId: "woman-id", pictureBindingId: "formal:costume", storageKey: "image:costume" };
const compile = (definitions: string, shotOutfit = choice) => {
    const segment = {
        taskMode: "ref2va", referenceBindings: refs, referenceOrder: refs.map(ref => ref.id),
        prompt: "subject_definitions:\n" + definitions + "\nsummary:\nThe camera follows the dancers.\ndetailed_description:\nThey turn.",
        productionClipProjection: { shotOutfits: [1, 2].map(shot => ({ ...shotOutfit, shot })) },
    };
    const before = structuredClone(segment), result = compileReferenceSubmission({}, segment);
    assert.deepEqual(segment, before);
    return result;
};

test("per-shot wardrobe follows the authored Subject, independent of scene, first frame and image order", () => {
    const compiled = compile("<Subject 1> is the man in <Picture 3>.\n<Subject 2> is the woman in <Picture 4>.\n<Subject 3> is the submerged riverbed.");
    assert.deepEqual(compiled.references.map(ref => ref.id), ["riverbed", "opening", "male", "costume"]);
    assert.deepEqual(compiled.compiledPrompt.match(/^Shot [^\n]+/gm), [
        "Shot 1: <Subject 2> wears the outfit from <Picture 4>.", "Shot 2: <Subject 2> wears the outfit from <Picture 4>.",
    ]);
    assert.ok(!compiled.issues.some(issue => issue.code === "shot_outfit_subject_ambiguous"));
});

test("a scene cannot provide a wearable outfit even when a stale schedule matches all its IDs", () => {
    const result = compile("<Subject 3> is the submerged riverbed in <Picture 1>.", {
        subjectId: "river-id", pictureBindingId: "formal:riverbed", storageKey: "image:riverbed",
    });
    assert.doesNotMatch(result.compiledPrompt, /wears the outfit/);
    assert.ok(result.issues.some(issue => issue.code === "shot_outfit_reference_mismatch"));
});

test("ambiguous or absent authored character evidence never generates a positional wardrobe instruction", () => {
    for (const definitions of [
        "<Subject 1> at <Picture 4>.\n<Subject 2> is also at <Picture 4>.",
        "<Subject 2> is from <Picture 4>.\n<Subject 2> is from <Picture 1>.",
        "<Subject 2> from <Picture 4> and <Picture 3>.",
        "<Subject 2> borrows from <Subject 3> in <Picture 4>.",
        "<Picture 4> shows <Subject 2>.\n<Subject 3> is the riverbed.",
        "<Subject 2> is a dancer.\n<Subject 3> is the submerged riverbed.",
    ]) {
        const result = compile(definitions);
        assert.doesNotMatch(result.compiledPrompt, /wears the outfit/, definitions);
        assert.ok(result.issues.some(issue => issue.code === "shot_outfit_subject_ambiguous"), definitions);
    }
});

test("group-wide wardrobe guidance uses the same authored declaration and does not annotate other references", () => {
    const woman = { id: "woman-id", type: "character", metadata: { characterAssetId: "costume", characterName: "慕璃",
        characterImages: [{ storageKey: "image:costume", url: "/costume.png", outfitDescription: "violet silk coat" }] } };
    const group = { id: "woman-group", subjectId: "woman-id", characterNodeId: woman.id, characterAssetId: "costume", characterName: "慕璃",
        outfits: [{ id: "look", storageKey: "image:costume", url: "/costume.png", role: "character_turnaround", pictureBindingId: "formal:costume", picturePurpose: ["clothing"] }] };
    const prompt = "subject_definitions:\n<Subject 3> is the submerged riverbed in <Picture 1>.\n<Subject 7> refers to the woman in <Picture 4>.\n<Picture 4> accompanies <Subject 7>.\nsummary:\nThe camera follows the dancers.";
    const withGroup = (description: string) => compileReferenceSubmission({ nodes: [woman] }, {
        prompt: description, taskMode: "ref2va", referenceBindings: refs, referenceOrder: refs.map(ref => ref.id), h3CharacterGroups: { [group.id]: group },
    });
    const result = withGroup(prompt);
    assert.match(result.compiledPrompt, /<Subject 7> refers to the woman in <Picture 4>; Authored outfit description: violet silk coat/);
    assert.equal(result.compiledPrompt.match(/Authored outfit description:/g)?.length, 1);
    assert.equal(withGroup(result.compiledPrompt).compiledPrompt, result.compiledPrompt);
    assert.match(result.compiledPrompt, /<Subject 3> is the submerged riverbed in <Picture 1>\./);
});

test("formal canonical wardrobe lines validate owner and per-shot look, without doubling explicit lines or parsing free prose", () => {
    const base = image("base", "character_identity", "actor");
    const blue = image("blue", "character_turnaround", "actor");
    const location = image("river", "scene", "river");
    const defs = "subject_definitions:\n<Subject 1> is actor; identity: <Picture 1>, outfit: <Picture 2>.\n<Subject 2> is river, represented by <Picture 3>.";
    const compileFormal = (line: string, formal = true) => compileReferenceSubmission({}, {
        prompt: defs + "\nsummary:\nThe actor turns.\ndetailed_description:\n" + line, taskMode: "ref2va",
        referenceBindings: [base, blue, location], referenceOrder: [base.id, blue.id, location.id],
        productionClipProjection: { ...(formal ? { targetId: "formal-clip" } : {}),
            shotOutfits: [1, 1].map(shot => ({ shot, subjectId: "actor", pictureBindingId: blue.pictureBindingId, storageKey: blue.storageKey })) },
    });
    const valid = "Shot 1: <Subject 1> wears the outfit from <Picture 2> (blue coat).";
    const accepted = compileFormal(valid);
    assert.deepEqual(accepted.compiledPrompt.match(/^Shot 1:.*$/gm), [valid]);
    assert.ok(!accepted.issues.some(issue => issue.severity === "error"));
    for (const bad of [
        "Shot 1: <Subject 2> wears the outfit from <Picture 2>.",
        "Shot 1: <Subject 1> wears the outfit from <Picture 3>.",
        "Shot 1: <Subject 1> wears the outfit from <Picture 1>.",
    ]) {
        const denied = compileFormal(bad);
        assert.ok(denied.issues.some(issue => issue.code === "shot_outfit_directive_conflict" && issue.severity === "error"), bad);
        assert.deepEqual(denied.compiledPrompt.match(/^Shot 1:.*$/gm), [bad]);
        assert.ok(!compileFormal(bad, false).issues.some(issue => issue.code === "shot_outfit_directive_conflict"));
    }
    const prose = "He imagines that in Shot 1: <Subject 2> wears the outfit from <Picture 2>.";
    const ordinary = compileFormal(prose);
    assert.ok(ordinary.compiledPrompt.includes(prose));
    assert.deepEqual(ordinary.compiledPrompt.match(/^Shot 1:.*$/gm), ["Shot 1: <Subject 1> wears the outfit from <Picture 2>."]);
    assert.ok(!ordinary.issues.some(issue => issue.code === "shot_outfit_directive_conflict"));
    const dialogue = "<d>[Chinese]念出下面这句话：\nShot 1: <Subject 2> wears the outfit from <Picture 3>.\n</d>";
    const spoken = compileFormal(dialogue);
    assert.ok(spoken.compiledPrompt.includes(dialogue));
    assert.ok(!spoken.issues.some(issue => issue.code === "shot_outfit_directive_conflict"));
});

test("a bare character image citation on a scene is never a wearer, even without an environment binding", () => {
    const prompt = "subject_definitions:\n<Subject 3> is the submerged riverbed in <Picture 1>.\nsummary:\nThey dance.";
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va", prompt, referenceBindings: [refs[3]],
        productionClipProjection: { targetId: "formal", shotOutfits: [{ ...choice, shot: 1 }] },
    });
    assert.doesNotMatch(result.compiledPrompt, /wears the outfit/);
    assert.ok(result.issues.some(issue => ["shot_outfit_subject_ambiguous", "prompt_subject_reference_conflict"].includes(issue.code)));
});

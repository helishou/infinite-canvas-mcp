import assert from "node:assert/strict";
import test from "node:test";
import "@/i18n";
import { compileReferenceSubmission, referenceGroupingInputHash } from "@basketikun/canvas-agent/reference-contract";
import { refsForSubmission } from "../../../../plugins/canvas/minimax-h3/src/services/h3-data";
import { boardData } from "./studio-detail-panel";
import { selectStudioClipMedia } from "./use-studio-data";

const production = { draft: { director: {
    source: { shots: [{ id: "sh", duration_frames: 168 }], segments: [{ id: "cut", shot_ids: ["sh"],
        state: { references: [{ assetId: "old", label: "<Picture 1>", storageKey: "image:old", sent: false }] } }] },
    artifacts: [{ kind: "h3", targetId: "cut", references: [{ assetId: "old", storageKey: "image:old" }] }],
} } } as any;
const scene = { id: "river", assetId: "scene", role: "scene", label: "<Picture 2>", storageKey: "image:river", mediaType: "image" };
const layout = { id: "layout", assetId: "pose", role: "blocking", label: "<Picture 1>", storageKey: "image:pose", mediaType: "image" };
const group = (id: string, name: string, role: string) => ({ id, characterNodeId: id, characterName: name, outfitEnabled: true,
    outfits: [{ id: id + "-look", name: "造型", role, storageKey: "image:" + id, url: "/media/" + id, enabled: true }] });
const base = { id: "clip-1", productionClipProjection: { targetId: "cut" }, duration: 7, taskMode: "ref2va",
    prompt: "<Picture 1> <Picture 2> <Picture 3> <Picture 4>", referenceBindings: [layout, scene], referenceOrder: ["river", "layout"],
    h3CharacterGroups: { actor: group("actor", "陆沉", "character_identity"), dragon: group("dragon", "慕璃", "character_turnaround") },
    results: [{ storageKey: "video:old", referenceBindings: [{ storageKey: "image:old" }] }] };

function project(segment: Record<string, unknown>, extra = {}, owner = production) {
    const canvas = { id: "board", revision: 12, ...extra, nodes: [{ id: "h3", type: "minimax-h3", metadata: { segments: [segment] } }] };
    const before = structuredClone(canvas);
    const card = boardData(owner, selectStudioClipMedia(canvas, "episode", owner.draft).clips).cards[0];
    assert.deepEqual(canvas, before, "read projection must not mutate stored bindings or archived results");
    return card;
}

test("Studio Clip 1 shows all four ordered H3 inputs, including both live outfits omitted from the stored array", () => {
    const card = project(base);
    assert.deepEqual(card.thumbnails.map(t => t.storageKey), ["image:river", "image:pose", "image:actor", "image:dragon"]);
    assert.deepEqual(card.thumbnails.map(t => t.label), ["图 1", "图 2", "图 3", "图 4"]);
    assert.ok(!card.thumbnails.some(t => t.sent === false), "stale state numbered Picture 1 is not the river");
    assert.deepEqual(card.thumbnails.map(t => t.bindingId), refsForSubmission(base as any).map(t => t.bindingId));
});

test("An explicitly empty current Clip never revives old artifact, segment state, or legacy bucket media", () => {
    const card = project({ ...base, h3CharacterGroups: {}, referenceBindings: [], refItems: [{ storageKey: "image:old" }] });
    assert.deepEqual(card.thumbnails, []);
    assert.deepEqual(card.submittedThumbnails, []);
});

test("Studio follows the current execution order after each reorder; voice and disabled rows cannot consume Picture slots", () => {
    const mixed = { ...base, referenceBindings: [...base.referenceBindings,
        { ...scene, id: "muted", enabled: false }, { ...scene, id: "voice", mediaType: "audio", storageKey: "audio:voice", role: "character_voice" }] };
    const ids = compileReferenceSubmission({}, mixed).references.map(ref => ref.id);
    for (let i = 0; i < ids.length; i++) {
        const segment = { ...mixed, referenceOrder: [...ids.slice(i), ...ids.slice(0, i)] };
        const expected = compileReferenceSubmission({}, segment).references;
        const card = project(segment);
        assert.deepEqual(card.thumbnails.map(t => [t.bindingId, t.storageKey, t.ordinal]),
            expected.map(t => [t.id, t.storageKey, t.mediaType === "image" ? t.ordinal : 0]));
        assert.deepEqual(card.thumbnails.map(t => t.bindingId), refsForSubmission(segment as any).map(t => t.bindingId));
    }
});

test("Current Clip resolves explicit looks and catalog values while keeping genuinely missing media visible", () => {
    const card = project({ ...base, h3CharacterGroups: {}, referenceBindings: [
        { ...layout, pictureBindingId: "picture:hero:look:image%3Anew" }, scene, { ...scene, assetId: "pending", id: "pending", storageKey: "" },
    ] }, { referenceCatalog: [{ ...scene, id: "scene", storageKey: "image:latest" }] });
    assert.deepEqual(card.thumbnails.map(t => t.storageKey), ["image:latest", "image:new", ""]);
    assert.equal(card.thumbnails[2].sent, false);
    assert.equal(card.thumbnails[2].ordinal, 0, "unavailable media has no insertable Picture token");
});

test("An aliased submission retains both archived scene identities in the authored Clip", () => {
    const owner = structuredClone(production);
    owner.draft.director.source.segments[0].state.references = [
        { assetId: "scene", storageKey: "image:river", sent: true }, { assetId: "west", storageKey: "image:legacy", sent: true },
    ];
    owner.draft.director.source.segments[0].state.sceneSubmission = {
        aliases: { other: "river" }, ordinals: { river: 1, layout: 2 },
    };
    const segment = { ...base, h3CharacterGroups: {}, referenceOrder: ["river", "other", "layout"], referenceBindings: [
        { ...scene, sourceNodeId: "east" }, { ...scene, id: "other", assetId: "west", sourceNodeId: "west", storageKey: "image:legacy" }, layout,
    ] };
    owner.draft.director.source.segments[0].state.sceneSubmission.inputHash =
        referenceGroupingInputHash(segment, compileReferenceSubmission({}, segment).references);
    const card = project(segment, {}, owner);
    assert.deepEqual(card.thumbnails.map(t => [t.nodeId, t.storageKey, t.ordinal]), [
        ["east", "image:river", 1], ["west", "image:legacy", 2], ["", "image:pose", 3],
    ]);
    assert.deepEqual(card.submittedThumbnails.map(t => [t.bindingId, t.ordinal]), [["river", 1], ["layout", 2]]);
    // Role, usage and task mode can change without changing image keys or slot ordering.
    // Delay the old production response until after the new canvas has arrived.
    for (const changed of [{ role: "blocking" }, { usage: "last_frame" }, { subjectId: "other-subject" },
        { pictureBindingId: "other-formal-scene" }, { mediaBinding: "fixed_archive" },
        { resultSelectionPolicy: { mode: "selected_result", resultId: "other" } }]) {
        const newer = project({ ...segment, referenceBindings: segment.referenceBindings.map(item =>
            item.id === "other" ? { ...item, ...changed } : item) }, { revision: 13 }, owner);
        assert.equal(newer.cardThumbnails.length, 3);
        assert.deepEqual(newer.submittedThumbnails.map(t => t.ordinal), [1, 2, 3]);
    }
    assert.equal(project({ ...segment, taskMode: "fl2v" }, { revision: 13 }, owner).cardThumbnails.length, 3);
    // A resolution save increments the canvas revision but leaves the grouping inputs intact.
    assert.equal(project({ ...segment, resolution: "1080p" }, { revision: 13 }, owner).cardThumbnails.length, 2);
    const edited = project({ ...segment, referenceBindings: segment.referenceBindings.slice(1) }, {}, owner);
    assert.deepEqual(edited.submittedThumbnails.map(t => t.bindingId), ["other", "layout"]);
    const replaced = project({ ...segment, referenceBindings: segment.referenceBindings.map(item =>
        item.id === "other" ? { ...item, storageKey: "image:new" } : item) }, {}, owner);
    assert.deepEqual(replaced.submittedThumbnails.map(t => t.storageKey), ["image:river", "image:new", "image:pose"]);
    for (const referenceOrder of [["layout", "river", "other"], ["other", "river", "layout"]]) {
        const reordered = project({ ...segment, referenceOrder }, {}, owner);
        assert.deepEqual(reordered.submittedThumbnails.map(t => t.bindingId), referenceOrder);
    }
});

test("exact scene aliases use submission ordinals even while the server plan is missing or stale", () => {
    const copy = { ...scene, id: "copy", assetId: "copy", storageKey: "image:stale-copy" };
    const catalog = [{ ...copy, id: "copy", storageKey: scene.storageKey }];
    const segment = { ...base, h3CharacterGroups: {}, referenceOrder: ["river", "copy", "layout"],
        referenceBindings: [scene, copy, layout] };
    const stale = structuredClone(production);
    stale.draft.director.source.segments[0].state.sceneSubmission = {
        aliases: { river: "copy" }, ordinals: { copy: 1, layout: 2 },
    };
    for (const state of [production, stale]) {
        const card = project(segment, { referenceCatalog: catalog }, state);
        assert.deepEqual(card.thumbnails.map(t => [t.bindingId, t.ordinal]), [["river", 1], ["copy", 2], ["layout", 3]]);
        assert.deepEqual(card.cardThumbnails.map(t => [t.bindingId, t.aliasOrdinals]), [["river", [2]], ["layout", []]]);
        assert.deepEqual(card.submittedThumbnails.map(t => [t.bindingId, t.ordinal]), [["river", 1], ["layout", 2]]);
    }
    const separate = project({ ...segment, referenceBindings: [scene, { ...copy, usage: "last_frame" }, layout] },
        { referenceCatalog: catalog });
    assert.deepEqual(separate.submittedThumbnails.map(t => t.bindingId), ["river", "copy", "layout"]);
    const composite = project({ ...segment, storyboardCompositeEnabled: true }, { referenceCatalog: catalog });
    assert.deepEqual(composite.submittedThumbnails.map(t => t.bindingId), ["river", "copy", "layout"],
        "a local projection cannot guess the server's composed-sheet ordinals");
});

test("a repeated three-picture scene/cast list has three card thumbnails and three submitted slots", () => {
    const first = [scene,
        { ...scene, id: "actor", assetId: "actor", subjectId: "actor", role: "character_identity", storageKey: "image:actor" },
        { ...scene, id: "dragon", assetId: "dragon", subjectId: "dragon", role: "character_turnaround", storageKey: "image:dragon" }];
    const referenceBindings = [...first, ...first.map(row => ({ ...row, id: row.id + "-copy" }))];
    const segment = { ...base, h3CharacterGroups: {}, referenceBindings,
        referenceOrder: referenceBindings.map(row => row.id), prompt: "Use <Picture 4> <Picture 5> <Picture 6>." };
    const card = project(segment);
    assert.equal(card.thumbnails.length, 6, "authored historical numbering remains inspectable");
    assert.deepEqual(card.cardThumbnails.map(t => [t.storageKey, t.aliasOrdinals]), [
        ["image:river", [4]], ["image:actor", [5]], ["image:dragon", [6]],
    ]);
    assert.deepEqual(card.submittedThumbnails.map(t => [t.storageKey, t.ordinal]), [
        ["image:river", 1], ["image:actor", 2], ["image:dragon", 3],
    ]);
    const compiled = compileReferenceSubmission({}, segment, { collapseSceneSlots: true });
    assert.deepEqual(card.submittedThumbnails.map(t => t.storageKey), compiled.references.map(t => t.storageKey));
    assert.equal(compiled.compiledPrompt, "Use <Picture 1> <Picture 2> <Picture 3>.");
});

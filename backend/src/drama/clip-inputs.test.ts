import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { compileReferenceSubmission, stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
import { applySegmentReferenceOverrides, claimableProductionClipNodes, clipInputOperations, dedupeReferenceSlotRows, formalStoryboardTrack, reconcileCharacterGroupOutfitSelection, remapEditedClipPictureTags, remapPromptPicturesByBinding, productionClipProjection, resolveChapterLookMedia, sharedAssetClipInputOperations, sourceDirectSegment } from "./clip-inputs.js";
import { refsForSegment, refsForSubmission } from "../../../plugins/canvas/minimax-h3/src/services/h3-data";

const OWNER = { kind: "episode" as const, id: "EP" };

// 造型章节范围：段要用的角色图从章节真值派生；无章/无命中时返回空表，调用方保持主图。
test("chapter look overrides the compiler's character image only when the chapter range matches", () => {
    const characterNode = { id: "CHAR", type: "character", metadata: { characterPrimaryIndex: 0, characterImages: [
        { storageKey: "image:base", url: "/base.png", outfit: "本体" },
        { storageKey: "image:early", url: "/early.png", outfit: "前期", fromChapter: 1, toChapter: 10 },
        { storageKey: "image:late", url: "/late.png", outfit: "后期", fromChapter: 11, toChapter: 0 },
    ] } };
    const ref = (storageKey: string) => ({ label: "<Picture 1> 角色", nodeId: "CHAR", storageKey, mediaType: "image" });
    const refs = [ref("image:base")];
    const pick = (chapters: number[]) => resolveChapterLookMedia(refs, [characterNode], chapters).get("CHAR")?.storageKey;
    assert.equal(pick([5]), "image:early");
    assert.equal(pick([12, 30]), "image:late");
    assert.equal(pick([]), undefined, "no chapter list -> keep the compiled primary");
    assert.equal(pick([40, 5]), "image:early", "smallest chapter decides");
    assert.equal(resolveChapterLookMedia(refs, [characterNode], [12]).get("CHAR")?.url, "/late.png");
    // 多张身份图引用不做替换；角色本体只有一套图也不做替换。
    assert.equal(resolveChapterLookMedia([ref("image:base"), ref("image:extra")], [characterNode], [12]).size, 0);
    assert.equal(resolveChapterLookMedia(refs, [{ ...characterNode, metadata: { ...characterNode.metadata, characterImages: [characterNode.metadata.characterImages[0]] } }], [12]).size, 0);
});

test("chapter look respects narrower ranges and never invents media for an unmatched chapter", () => {
    const node = (images: Array<Record<string, unknown>>) => ({ id: "CHAR", type: "character", metadata: { characterPrimaryIndex: 1, characterImages: images } });
    const ref = [{ label: "<Picture 1> 角色", nodeId: "CHAR", storageKey: "image:base", mediaType: "image" }];
    const narrow = resolveChapterLookMedia(ref, [node([
        { storageKey: "image:base" }, { storageKey: "image:narrow", fromChapter: 1, toChapter: 5 }, { storageKey: "image:wide", fromChapter: 1, toChapter: 50 },
    ])], [3]).get("CHAR")?.storageKey;
    assert.equal(narrow, "image:narrow");
    assert.equal(resolveChapterLookMedia(ref, [node([
        { storageKey: "image:base" }, { storageKey: "image:far", fromChapter: 20, toChapter: 30 },
    ])], [5]).size, 0, "unmatched chapter -> no override, primary wins");
});

test("workbench keyframe edits refresh the existing storyboard slot instead of retaining old media", () => {
    const data = { director: { source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
        fps_num: 24, fps_den: 1, shots: [{ id: "S", duration_frames: 24,
            keyframes: [{ id: "KF-S-WORKBENCH", assetId: "FRAME", requiredForSubmission: true, anchor: "opening", sourceNode: { nodeId: "NEW" } }] }] },
        assets: { FRAME: { storageKey: "image:new", nodeId: "NEW" } } }, shots: [] } as any;
    const existing = { storyboardShots: [{ id: "S", duration: 1, referenceBindingId: "slot" }],
        referenceBindings: [{ id: "slot", assetId: "FRAME", role: "storyboard", mediaType: "image", storageKey: "image:old", sourceNodeId: "OLD" }] };
    const track = formalStoryboardTrack(data, { shotIds: ["S"] } as any, existing)!;
    assert.equal(track.storyboardShots[0].referenceBindingId, "slot");
    assert.equal(track.referenceBindings?.length, 1);
    assert.equal(track.referenceBindings?.[0].storageKey, "image:new");
    assert.equal(track.referenceBindings?.[0].sourceNodeId, "NEW");
    assert.equal(existing.referenceBindings[0].storageKey, "image:old");
    data.director.source.shots[0].keyframes = [];
    const cleared = formalStoryboardTrack(data, { shotIds: ["S"] } as any, existing)!;
    assert.equal(cleared.storyboardShots[0].referenceBindingId, undefined);
    assert.deepEqual(cleared.referenceBindings, []);
});

test("text-only storyboard projection does not resurrect an archived shot frame", () => {
    const data = { settings: { storyboardImageMode: "skip" },
        director: { source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
            fps_num: 24, fps_den: 1, shots: [{ id: "S", duration_frames: 48, keyframes: [
                { id: "KF-S", assetId: "FRAME", requiredForSubmission: true, anchor: "opening", sourceNode: { nodeId: "FRAME-NODE" } },
            ] }] },
            assets: { FRAME: { storageKey: "image:archived", nodeId: "FRAME-NODE" } } }, shots: [] } as any;
    const existing = { storyboardShots: [{ id: "S", duration: 1, referenceBindingId: "slot" }],
        referenceBindings: [
            { id: "slot", assetId: "FRAME", role: "storyboard", mediaType: "image", storageKey: "image:archived" },
            { id: "scene", role: "scene", mediaType: "image", storageKey: "image:scene" },
        ] };
    const group = { shotIds: ["S"] } as any;
    const track = formalStoryboardTrack(data, group, existing, existing.referenceBindings)!;
    assert.deepEqual(track.storyboardShots, [{ id: "S", duration: 2 }]);
    assert.deepEqual(track.referenceBindings, [existing.referenceBindings[1]]);
    assert.equal(data.director.assets.FRAME.storageKey, "image:archived");
    assert.equal(existing.storyboardShots[0].referenceBindingId, "slot");
    assert.deepEqual(formalStoryboardTrack(data, group, { ...existing, ...track }, existing.referenceBindings)!.storyboardShots,
        track.storyboardShots);
});

function layoutFor(...groups: Array<{ id: string; nodeId: string; sceneId: string }>) {
    return {
        schemaVersion: 1, algorithmVersion: "test", canvasId: "CANVAS", owner: OWNER,
        structureHash: "0".repeat(64), geometryHash: "0".repeat(64), planHash: "0".repeat(64),
        regions: [], diagnostics: [],
        units: groups.map(group => ({
            id: `unit-${group.id}`, area: "video" as const, targets: [`segment:${group.id}`], sceneId: group.sceneId,
            bounds: { position: { x: 0, y: 0 }, size: { width: 320, height: 240 } }, status: "materialized" as const,
            members: [{ role: "video" as const, nodeId: group.nodeId, nodeType: "minimax-h3:video", position: { x: 0, y: 0 }, size: { width: 320, height: 240 } }],
        })),
    } as any;
}

const h3Node = (id: string, sceneId: string, segments: Array<Record<string, any>>) => ({
    id, type: "minimax-h3:video",
    metadata: { productionOwnerKind: "episode", productionOwnerId: OWNER.id, productionSceneId: sceneId, segments },
});

/** A projected Clip row without a manual-edit baseline, so only the orphan sweep can decide its fate. */
const projectedClip = (id: string, targetId: string) => ({ id, duration: 4, prompt: "compiled", status: "success", productionClipProjection: { targetId, sourceHash: "h" } });

const twoSceneProduction = {
    director: {
        assets: {}, shotInputs: {}, artifacts: [],
        source: {
            fps_num: 24, fps_den: 1,
            script_scenes: [{ id: "SC-A", scene_id: "ROOM-A", scene_name: "A", text: "" }, { id: "SC-B", scene_id: "ROOM-B", scene_name: "B", text: "" }],
            shots: [{ id: "SH-A", scene_id: "ROOM-A", duration_frames: 96 }, { id: "SH-B", scene_id: "ROOM-B", duration_frames: 96 }],
            segments: [{ id: "CLIP_A", shot_ids: ["SH-A"] }, { id: "CLIP_B", shot_ids: ["SH-B"] }],
        },
    },
    clipGroups: [
        { id: "CLIP_A", shotIds: ["SH-A"], nodeId: "H3-A", segmentId: "clip-a" },
        { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-B", segmentId: "clip-b" },
    ],
    settings: {},
} as any;

const layout = layoutFor({ id: "CLIP_A", nodeId: "H3-A", sceneId: "SC-A" }, { id: "CLIP_B", nodeId: "H3-B", sceneId: "SC-B" });
const onlyClipA = { ...twoSceneProduction, clipGroups: [twoSceneProduction.clipGroups[0]] };
const project = (...nodes: Array<Record<string, any>>) => ({ id: "CANVAS", revision: 10, nodes, connections: [] });
const kinds = (operations: Array<Record<string, any>>, type: string) => operations.filter(operation => operation.type === type);
const deletes = (operations: Array<Record<string, any>>) => kinds(operations, "delete_h3_segment").map(operation => String(operation.segmentId));
const adds = (operations: Array<Record<string, any>>) => kinds(operations, "add_h3_segment").map(operation => `${operation.nodeId}:${operation.segment.id}`);

test("formal prompt Picture ordinals rebase by binding identity and reject changed reference sets", () => {
    const binding = (id: string, sourceNodeId: string, storageKey: string) => ({
        id, sourceNodeId, storageKey, mediaType: "image", enabled: true,
    });
    const compiled = [binding("scene", "scene-node", "image:room"), binding("shenyan", "shenyan-node", "image:shenyan")];
    const reordered = [...compiled].reverse();
    const prompt = "<Subject 1> Shenyan <Picture 2>; <Subject 3> room <Picture 1>.";
    assert.equal(remapPromptPicturesByBinding(prompt, compiled, reordered),
        "<Subject 1> Shenyan <Picture 1>; <Subject 3> room <Picture 2>.");
    assert.equal(remapPromptPicturesByBinding(prompt, compiled, compiled.slice(1)), undefined,
        "a deleted reference must not produce a partially rebound Prompt");
    const formalOrder = [binding("shenyan-source", "shenyan-node", "image:shenyan"), binding("hongxiao-source", "hongxiao-node", "image:hongxiao"), binding("scene-source", "scene-node", "image:room")];
    const effectiveH3Order = [
        binding("scene-binding", "scene-node", "image:room"),
        binding("shenyan-group-binding", "shenyan-node", "image:shenyan"),
        binding("hongxiao-group-binding", "hongxiao-node", "image:hongxiao"),
    ];
    assert.equal(remapPromptPicturesByBinding("Shenyan <Picture 1>; Hongxiao <Picture 2>; scene <Picture 3>.", formalOrder, effectiveH3Order),
        "Shenyan <Picture 2>; Hongxiao <Picture 3>; scene <Picture 1>.",
        "the final H3 input order includes standalone references before derived character-group images");
});

test("legacy bindings only match by source node plus media identity when unique", () => {
    const legacy = [{ sourceNodeId: "person", storageKey: "image:portrait", mediaType: "image" }];
    const current = [{ id: "new-id", sourceNodeId: "person", storageKey: "image:portrait", mediaType: "image" }];
    assert.equal(remapPromptPicturesByBinding("<Picture 1>", legacy, current), "<Picture 1>");
    assert.equal(remapPromptPicturesByBinding("<Picture 1>", legacy, [
        ...current, { id: "duplicate", sourceNodeId: "person", storageKey: "image:portrait", mediaType: "image" },
    ]), undefined);
    assert.equal(remapPromptPicturesByBinding("<Picture 1>", legacy, [{ ...current[0], sourceNodeId: "other" }]), undefined);
});

test("Picture remap prefers stable slots over duplicate physical media and preserves literal dialogue", () => {
    const row = { sourceNodeId: "CHAR", storageKey: "image:shared", mediaType: "image", enabled: true, usage: "reference" };
    const first = { ...row, id: "first", subjectId: "wearer-a", pictureBindingId: "look-a", role: "identity" };
    const second = { ...row, id: "second", subjectId: "wearer-b", pictureBindingId: "look-b", role: "identity" };
    const prompt = 'A <Picture 1>, B <Picture 2>. <d>展示 <Picture 1> 和 <Picture 99></d>';
    assert.equal(remapPromptPicturesByBinding(prompt, [first, second], [second, first]),
        'A <Picture 2>, B <Picture 1>. <d>展示 <Picture 1> 和 <Picture 99></d>');
    assert.equal(remapPromptPicturesByBinding("A <Picture 1>", [first], [
        { ...row, id: "legacy-alias" }, first,
    ]), "A <Picture 2>", "an exact row wins over a weaker same-source alias");
    assert.equal(remapPromptPicturesByBinding("A <Picture 1>", [first], [
        { ...row, id: "legacy-alias" }, { ...first, id: "new-slot" },
        { ...first, id: "different-slot", pictureBindingId: "another-look" },
    ]), "A <Picture 2>", "a formal picture wins over a weaker same-source alias");
    assert.equal(remapPromptPicturesByBinding("A <Picture 1>", [first], [
        first, { ...first },
    ]), undefined, "a duplicated exact slot is not a uniquely proven ordinal");
    assert.equal(remapPromptPicturesByBinding("A <Picture 1>", [first], [
        { ...first, subjectId: "wearer-b" }, { ...first, id: "alias" },
    ]), undefined, "a conflicting exact row must not fall back to a duplicate physical-media row");
    assert.equal(remapPromptPicturesByBinding("A <Picture 1>", [first], [
        { ...first, id: "different-slot", pictureBindingId: "another-look" },
    ]), undefined, "a distinct formal picture cannot inherit the citation from identical bytes");
});

test("Picture remap never treats an independent anchor as an ordinary reference", () => {
    const ordinary = { id: "ordinary", sourceNodeId: "scene", storageKey: "image:room", role: "scene", usage: "reference" };
    const anchor = { ...ordinary, id: "anchor", usage: "first_frame" };
    assert.equal(remapPromptPicturesByBinding("Room <Picture 1>", [ordinary], [anchor, ordinary]), "Room <Picture 2>");
    assert.equal(remapPromptPicturesByBinding("Room <Picture 1>", [ordinary], [anchor]), undefined);
    const legacy = { sourceNodeId: "scene", storageKey: "image:room", role: "environment" };
    assert.equal(remapPromptPicturesByBinding("Room <Picture 1>", [legacy], [anchor, ordinary]), "Room <Picture 2>");
});

test("formal Subject picture selection disables every unselected derived character outfit", () => {
    const groups = {
        red: { id: "red", characterNodeId: "red-node", subjectId: "SUB-RED", outfitEnabled: true, outfits: [
            { id: "white", name: "white", storageKey: "image:white", enabled: true },
            { id: "nude", name: "nude", storageKey: "image:nude", enabled: true },
        ] },
    };
    const bindings = [{ id: "white-binding", assetId: "white-asset", groupId: "red", outfitId: "white", sourceNodeId: "red-node", storageKey: "image:white", mediaType: "image", enabled: true }];
    const projected = reconcileCharacterGroupOutfitSelection(groups, bindings) as typeof groups;
    assert.deepEqual(projected.red.outfits.map(outfit => [outfit.id, outfit.enabled]), [["white", true], ["nude", false]]);
    assert.equal(projected.red.outfitEnabled, true);
});

test("a full projection inserts every current Clip, including rows lost earlier", () => {
    const missing = project(h3Node("H3-A", "SC-A", []), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    assert.deepEqual(adds(clipInputOperations(missing, twoSceneProduction, layout, {}, new Set()).operations), ["H3-A:clip-a"]);

    // An already present row is updated in place rather than duplicated.
    const complete = project(h3Node("H3-A", "SC-A", [projectedClip("clip-a", "CLIP_A")]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    assert.deepEqual(adds(clipInputOperations(complete, twoSceneProduction, layout, {}, new Set()).operations), []);

    // A Clip that left the production timeline is still cleaned up.
    const drifted = project(h3Node("H3-A", "SC-A", [projectedClip("clip-a", "CLIP_A"), projectedClip("clip-gone", "CLIP_GONE")]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    assert.deepEqual(deletes(clipInputOperations(drifted, twoSceneProduction, layout, {}, new Set()).operations), ["clip-gone"]);
});

test("a Clip inserted mid-timeline inherits scene bindings, character groups, and mode from sibling rows", () => {
    const sibling = {
        ...projectedClip("clip-a", "CLIP_A"), taskMode: "ref2va",
        referenceBindings: [
            { id: "scene-binding", role: "scene", usage: "reference", picturePurpose: ["scene"], sourceNodeId: "scene-node", storageKey: "image:room", mediaType: "image", enabled: true },
            { id: "shot-binding", role: "storyboard", usage: "first_last", sourceNodeId: "frame-node", storageKey: "image:frame", mediaType: "image", enabled: true },
        ],
        h3CharacterGroups: { "group-muli": { id: "group-muli", characterNodeId: "entity-muli", subjectId: "SUBJ-MULI", outfitEnabled: true, outfits: [{ id: "o1", name: "ritual", storageKey: "image:ritual", enabled: true }] } },
    };
    const sameNodeLayout = layoutFor({ id: "CLIP_A", nodeId: "H3-A", sceneId: "SC-A" }, { id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" });
    const inserted = structuredClone(twoSceneProduction);
    inserted.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    const canvas = project(h3Node("H3-A", "SC-A", [structuredClone(sibling)]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    const added = clipInputOperations(canvas, inserted, sameNodeLayout, {}, new Set(["CLIP_B"])).operations
        .find(operation => operation.type === "add_h3_segment" && operation.nodeId === "H3-A");
    assert.ok(added, "the inserted Clip must materialize on the shared scene node");
    const segment = (added as any).segment;
    assert.equal(segment.taskMode, "ref2va", "sibling mode is inherited when the source carries no derived mode");
    assert.deepEqual(segment.referenceBindings.map(binding => binding.id), ["scene-binding"], "only role/usage scene bindings are inherited");
    assert.deepEqual(Object.keys(segment.h3CharacterGroups), ["group-muli"], "character groups are inherited from the sibling row");

    // A formal-source derived mode still wins over the inherited sibling mode.
    const derived = structuredClone(inserted);
    derived.director.source.segments[1].mode = "T2VA";
    const derivedAdded = clipInputOperations(project(h3Node("H3-A", "SC-A", [structuredClone(sibling)]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")])),
        derived, sameNodeLayout, {}, new Set(["CLIP_B"])).operations.find(operation => operation.type === "add_h3_segment" && operation.nodeId === "H3-A");
    assert.equal((derivedAdded as any).segment.taskMode, "t2v", "derived source mode overrides the sibling-inherited mode");
});

test("a new Clip inherits one scene image even when every sibling holds the same media", () => {
    const siblings = [1, 2, 3].map(i => ({
        ...projectedClip(`clip-a${i}`, `CLIP_A${i}`), taskMode: "ref2va",
        referenceBindings: [
            { id: `scene-binding-${i}`, role: "scene", usage: "reference", assetId: "scene", storageKey: "image:same-scene", mediaType: "image", enabled: true, order: 0 },
            { id: `shot-binding-${i}`, role: "storyboard", usage: "first_last", storageKey: `image:frame-${i}`, mediaType: "image", enabled: true, order: 1 },
        ],
    }));
    const inserted = structuredClone(twoSceneProduction);
    inserted.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    const sameNodeLayout = layoutFor({ id: "CLIP_A", nodeId: "H3-A", sceneId: "SC-A" }, { id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" });
    const added = clipInputOperations(project(h3Node("H3-A", "SC-A", siblings)), inserted, sameNodeLayout, {}, new Set(["CLIP_B"])).operations
        .find(operation => operation.type === "add_h3_segment" && operation.nodeId === "H3-A") as any;
    assert.ok(added);
    assert.deepEqual(added.segment.referenceBindings.map((binding: any) => binding.id), ["scene-binding-1"],
        "the same scene image owned by many sibling Clips occupies one Picture slot");
    assert.equal(added.segment.referenceBindings[0].order, 0);
});

test("a pending T2V Clip inherits no image references from sibling rows", () => {
    const sibling = {
        ...projectedClip("clip-a", "CLIP_A"), taskMode: "ref2va",
        referenceBindings: [{ id: "scene-binding", role: "scene", usage: "reference", assetId: "scene", storageKey: "image:room", mediaType: "image", enabled: true, order: 0 }],
    };
    const inserted = structuredClone(twoSceneProduction);
    inserted.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    inserted.director.source.segments[1].mode = "T2VA";
    const sameNodeLayout = layoutFor({ id: "CLIP_A", nodeId: "H3-A", sceneId: "SC-A" }, { id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" });
    const added = clipInputOperations(project(h3Node("H3-A", "SC-A", [sibling])), inserted, sameNodeLayout, {}, new Set(["CLIP_B"])).operations
        .find(operation => operation.type === "add_h3_segment" && operation.nodeId === "H3-A") as any;
    assert.ok(added);
    assert.equal(added.segment.taskMode, "t2v");
    assert.deepEqual(added.segment.referenceBindings, [], "T2V ignores references, so none may be inherited");
});

test("a formal character group inherited from a sibling is scoped by the new Clip's Shot subjects", () => {
    const sibling = {
        ...projectedClip("clip-a", "CLIP_A"), taskMode: "ref2va",
        h3CharacterGroups: { "group-muli": { id: "group-muli", characterNodeId: "entity-muli", subjectId: "Mu Li", outfitEnabled: true, outfits: [{ id: "o1", name: "ritual", storageKey: "image:ritual", enabled: true }] } },
    };
    const sameNodeLayout = layoutFor({ id: "CLIP_A", nodeId: "H3-A", sceneId: "SC-A" }, { id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" });
    const production: any = structuredClone(twoSceneProduction);
    production.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    production.director.source.subject_registry = [{ id: "EP2-SUBJ-MULI", pictureBindings: [{ id: "EP2-PB-MULI", sourceNode: { nodeId: "entity-muli" } }] }];
    const canvas = project(h3Node("H3-A", "SC-A", [sibling]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    const addFor = (data: typeof production) => clipInputOperations(canvas, data, sameNodeLayout, {}, new Set(["CLIP_B"]))
        .operations.find(operation => operation.type === "add_h3_segment" && operation.nodeId === "H3-A") as any;

    const unused = addFor(production);
    assert.deepEqual(unused.segment.h3CharacterGroups, {}, "a display-name subjectId is resolved through the exact character node and omitted when the new Shots do not use it");

    const visible = structuredClone(production);
    visible.director.source.shots.find((shot: any) => shot.id === "SH-B").subject_usages = [{ subjectId: "EP2-SUBJ-MULI", presentation: "visible" }];
    const included = addFor(visible).segment.h3CharacterGroups["group-muli"];
    assert.equal(included.subjectId, "EP2-SUBJ-MULI", "inherited formal groups use the stable Subject ID");
    assert.equal(included.outfitEnabled, true);
});

test("new Subject Clips do not inherit a sibling's unrelated asset-library character images", () => {
    const production = structuredClone(twoSceneProduction);
    Object.assign(production.director.source, { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, subject_registry: [] });
    production.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    const sibling = { ...projectedClip("clip-a", "CLIP_A"), taskMode: "ref2va",
        referenceBindings: [{ id: "scene", assetId: "scene", role: "scene", storageKey: "image:room", mediaType: "image", enabled: true }],
        h3CharacterGroups: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`library-${index}`, {
            id: `library-${index}`, characterNodeId: `library-node-${index}`, subjectId: `old-subject-${index}`,
            outfitEnabled: true, outfits: [{ id: `outfit-${index}`, storageKey: `image:library-${index}`, enabled: true }],
        }])),
    };
    assert.equal(refsForSegment(sibling as any).length, 18, "the H3 reference-list resolver expands the contaminated sibling to 18 images");
    const before = structuredClone(sibling);
    const operations = clipInputOperations(project(h3Node("H3-A", "SC-A", [sibling])), production,
        layoutFor({ id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" }), {}, new Set(["CLIP_B"]), new Set(["CLIP_B"]), undefined, undefined, new Set(["CLIP_B"])).operations;
    const added = operations.find(operation => operation.type === "add_h3_segment") as any;
    assert.ok(added);
    assert.deepEqual(added.segment.h3CharacterGroups, {}, "a new Shot without Subject usages must not acquire the sibling's entire library");
    assert.deepEqual(added.segment.referenceBindings.map((binding: any) => binding.id), ["scene"]);
    assert.equal(refsForSegment(added.segment).length, 1, "the rendered Clip inputs stay at the single inherited scene image");
    assert.deepEqual(sibling, before, "planning must not mutate sibling inputs");
});

test("new Subject Clips inherit only outfits selected by the new Shot, including default and explicit-empty selection", () => {
    const production = structuredClone(twoSceneProduction);
    const picture = (id: string) => ({ id, assetId: id, provides: ["identity"], defaultFor: id === "selected" ? ["identity"] : [], sourceNode: { nodeId: "actor" } });
    Object.assign(production.director.source, { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
        subject_registry: [{ id: "SUB-ACTOR", pictureBindings: [picture("selected"), picture("other")] }] });
    production.clipGroups[1] = { id: "CLIP_B", shotIds: ["SH-B"], nodeId: "H3-A", segmentId: "clip-b-new" };
    const sibling = { ...projectedClip("clip-a", "CLIP_A"), h3CharacterGroups: { actor: {
        id: "actor-group", subjectId: "SUB-ACTOR", characterNodeId: "actor", outfitEnabled: true,
        voiceEnabled: true, voice: { url: "/voice.wav" },
        outfits: ["selected", "other"].map(id => ({ id: `outfit-${id}`, pictureBindingId: id, storageKey: `image:${id}`, enabled: true })),
    } } };
    const before = structuredClone(sibling);
    const addFor = (presentation: string, mode: string, ids: string[]) => {
        production.director.source.shots[1].subject_usages = [{ subjectId: "SUB-ACTOR", presentation, pictureBindingMode: mode, pictureBindingIds: ids }];
        return (clipInputOperations(project(h3Node("H3-A", "SC-A", [sibling])), production,
            layoutFor({ id: "CLIP_B", nodeId: "H3-A", sceneId: "SC-A" }), {}, new Set(["CLIP_B"]), new Set(["CLIP_B"]), undefined, undefined, new Set(["CLIP_B"]))
            .operations.find(operation => operation.type === "add_h3_segment") as any).segment.h3CharacterGroups.actor;
    };
    assert.deepEqual(addFor("visible", "default", []).outfits.map((outfit: any) => [outfit.pictureBindingId, outfit.enabled]), [["selected", true], ["other", false]]);
    assert.equal(addFor("visible", "explicit", []).outfitEnabled, false);
    assert.deepEqual(addFor("visible", "explicit", ["other"]).outfits.map((outfit: any) => [outfit.pictureBindingId, outfit.enabled]), [["selected", false], ["other", true]]);
    const offscreen = addFor("offscreen_voice", "default", []);
    assert.equal(offscreen.outfitEnabled, false);
    assert.equal(offscreen.voiceEnabled, true);
    assert.deepEqual(sibling, before);

    // Older groups lack pictureBindingId on outfit rows, but their saved
    // reference snapshots still link the exact selected binding to its slot.
    (sibling as any).referenceBindings = [{ id: "snapshot", pictureBindingId: "selected", sourceNodeId: "actor", outfitId: "outfit-selected", storageKey: "image:selected" }];
    for (const outfit of sibling.h3CharacterGroups.actor.outfits) delete (outfit as any).pictureBindingId;
    assert.deepEqual(addFor("visible", "default", []).outfits.map((outfit: any) => [outfit.id, outfit.enabled]), [["outfit-selected", true], ["outfit-other", false]]);
});

test("a Shot-local projection neither adds outside its targets nor sweeps other nodes", () => {
    const missing = project(h3Node("H3-A", "SC-A", []), h3Node("H3-B", "SC-B", []));
    const scoped = clipInputOperations(missing, twoSceneProduction, layout, {}, new Set(), new Set(["CLIP_B"]));
    assert.deepEqual(adds(scoped.operations), [], "only the groups this operation created may be added");

    const intact = project(h3Node("H3-A", "SC-A", [projectedClip("clip-a", "CLIP_A")]), h3Node("H3-B", "SC-B", [projectedClip("clip-b", "CLIP_B")]));
    assert.deepEqual(deletes(clipInputOperations(intact, twoSceneProduction, layout, {}, new Set(), new Set(["CLIP_B"])).operations), [], "untouched scene must not lose its Clips");
});

test("pending Clip compilation preserves existing inputs and does not report a missing artifact", () => {
    const existing = { ...projectedClip("clip-a", "CLIP_A"), resultStorageKey: "video:previous", prompt: "previous compiled prompt" };
    const current = project(h3Node("H3-A", "SC-A", [existing]));
    const result = clipInputOperations(current, onlyClipA, layout, {}, new Set(), new Set(["CLIP_A"]), undefined, undefined, new Set(["CLIP_A"]));
    assert.deepEqual(result.referenceSync, []);
    assert.deepEqual(result.operations, []);
    assert.equal(existing.prompt, "previous compiled prompt");
    assert.equal(existing.resultStorageKey, "video:previous");
});

test("Clip diagnostics distinguish a missing artifact from a changed compiler", () => {
    const current = project(h3Node("H3-A", "SC-A", [projectedClip("clip-a", "CLIP_A")]));
    const production = { ...onlyClipA, shots: [{ id: "SH-A", duration: 4 }] };
    const missing = clipInputOperations(current, production, layout).referenceSync[0];
    assert.equal(missing.diagnostics[0].code, "COMPILATION_ARTIFACT_MISSING");
    const data = structuredClone(production);
    data.director.engine = { compilerHashes: { h3: "current" } };
    data.director.artifacts = [{ kind: "h3", targetId: "CLIP_A", status: "ready", prompt: "old prompt", sha256: "old",
        receipt: { engine: { compilerHashes: { h3: "old" } } } }];
    const stale = clipInputOperations(current, data, layout).referenceSync[0];
    assert.equal(stale.diagnostics[0].code, "COMPILATION_ARTIFACT_STALE");
    assert.equal(stale.diagnostics[0].staleReason, "compiler_changed");
    assert.match(stale.diagnostics[0].message, /编译器已更新/);
});

const characterGroup = (outfitId: string) => ({
    "character-group-asset-1": {
        id: "character-group-asset-1", characterName: "红绡", characterNodeId: "character-1", subjectId: "character-1",
        outfits: [{ id: outfitId, url: "/media/image%3Aa", storageKey: "image:a", name: "形象", role: "character_turnaround", enabled: true }],
        voiceEnabled: false, outfitEnabled: true,
    },
});

// The obsolete Shot must not overlap SH-A: current timeline re-partitioning
// intentionally reclaims matching rows before the orphan sweep.
const authoredFields = { sourceShotId: "SH-GONE", title: "推门入雨", duration: 4, taskMode: "ref2va", prompt: "compiled", referenceBindings: [],
    tailFrameContinuation: false, motionContextEnabled: false, directorEngine: { runtimeId: "runtime" }, directorSourceHash: "h",
    styleTemplateId: null, storyboardShots: [], aspectRatio: "16:9", modelName: "model" };

/** The Clip's character groups were re-derived after the source character node was replaced. */
const regeneratedGroupClip = (overrides: Record<string, any> = {}) => ({
    id: "clip-stale", ...authoredFields, status: "success",
    h3CharacterGroups: characterGroup("outfit-binding-regenerated"),
    productionClipProjection: { targetId: "CLIP_GONE", sourceHash: "h",
        nextValues: { ...authoredFields, h3CharacterGroups: characterGroup("outfit-binding-original") } },
    ...overrides,
});

test("regenerated character-group identity does not freeze an obsolete Clip as manually edited", () => {
    const clip = (overrides: Record<string, any> = {}) => project(h3Node("H3-A", "SC-A", [regeneratedGroupClip(overrides)]));

    assert.deepEqual(deletes(clipInputOperations(clip(), onlyClipA, layout, {}, new Set()).operations), ["clip-stale"]);
    assert.deepEqual(deletes(clipInputOperations(clip({ title: "人工改过的标题" }), onlyClipA, layout, {}, new Set()).operations), [], "a real edit must keep the Clip");
    assert.deepEqual(deletes(clipInputOperations(clip({ h3CharacterGroups: { "character-group-asset-1": { ...characterGroup("outfit-binding-regenerated")["character-group-asset-1"], outfitEnabled: false } } }), onlyClipA, layout, {}, new Set()).operations), [], "disabling outfits is an authored edit");
});

test("无编译回执时源稿直投 prompt、参考图及本段对下一段的尾帧开关", () => {
    // 尾帧锚点由前段输出。只有当前相邻的 outgoing boundary 能开启捕获。
    const data = structuredClone(twoSceneProduction);
    data.director.source.segments[0] = {
        id: "CLIP_A", mode: "Ref2VA", prompt: "<Picture 1> 场景图", duration: 4,
        referenceBindings: [{ id: "rb-1", assetId: "scene-1", role: "scene", mediaType: "image", storageKey: "image:scene", enabled: true, order: 0 }],
    };
    data.director.boundaries = [
        { from: "CLIP_PREV", to: "CLIP_A", tailFrame: true, motionContext: false, videoContinuation: false, reason: "stale incoming edge" },
        { from: "CLIP_A", to: "CLIP_B", tailFrame: true, motionContext: false, videoContinuation: false, reason: "continue motion" },
    ];
    // 画布上还没有 CLIP_A 行，materializeTargets 强制新建。
    const current = project(h3Node("H3-A", "SC-A", []));
    const result = clipInputOperations(current, data, layout, {}, new Set(["CLIP_A"]));
    const added = kinds(result.operations, "add_h3_segment").find(op => op.segment?.productionClipProjection?.targetId === "CLIP_A");
    assert.ok(added, "无编译回执也应产出画布段，而非 blocked");
    assert.equal(added.segment.prompt, "<Picture 1> 场景图", "提示词从源稿直投");
    assert.equal(added.segment.referenceBindings[0].storageKey, "image:scene", "参考图从源稿直投");
    assert.equal(added.segment.tailFrameContinuation, true, "尾帧开关存储在输出锚点的前段");
    data.director.boundaries.pop();
    const incomingOnly = clipInputOperations(current, data, layout, {}, new Set(["CLIP_A"]));
    const incomingOnlyClip = kinds(incomingOnly.operations, "add_h3_segment").find(op => op.segment?.productionClipProjection?.targetId === "CLIP_A");
    assert.equal(incomingOnlyClip?.segment.tailFrameContinuation, false, "incoming edge 不得意外开启前往下一段的尾帧捕获");
    assert.equal(result.referenceSync.find(s => s.targetId === "CLIP_A")?.status, "ready");
});

test("段级换造型的 lookOverrides 覆盖画布已有绑定，而不是只补缺", () => {
    const data = structuredClone(twoSceneProduction);
    data.director.source.subject_registry = [{
        id: "SUB-1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "EP", kind: "character", id: "SUB-1" },
        pictureBindings: [
            { id: "PB-OLD", assetId: "char-1", sourceNode: { nodeId: "CHAR" }, selection: { mode: "node_selection" }, provides: ["identity"] },
            { id: "PB-NEW", assetId: "char-1", sourceNode: { nodeId: "CHAR" }, selection: { mode: "selected_result", resultId: "CHAR:character-image:image:new" }, provides: ["clothing"] },
        ],
    }];
    data.director.source.segments[0] = {
        id: "CLIP_A", mode: "Ref2VA", duration: 4,
        referenceBindings: [{ id: "rb-1", assetId: "char-1", role: "character", mediaType: "image", storageKey: "image:old", enabled: true, order: 0 }],
        referenceOverrides: { mode: "auto", order: [], disabled: [], lookOverrides: [{ subjectId: "SUB-1", fromStorageKey: "image:old", toStorageKey: "image:new" }] },
    } as any;
    const existing = {
        id: "clip-a", prompt: "",
        referenceBindings: [{ id: "rb-1", assetId: "char-1", role: "character", mediaType: "image", storageKey: "image:old", enabled: true, order: 0 }],
        referenceOrder: ["rb-1"],
    } as any;
    const segment = sourceDirectSegment(project(h3Node("H3-A", "SC-A", [])), data as any,
        { id: "CLIP_A", nodeId: "H3-A", shotIds: [] } as any, "clip-a", existing, {}, false);
    assert.ok(segment, "应产出段");
    assert.equal(segment!.referenceBindings[0].storageKey, "image:new", "显式换造型必须压过画布已有绑定");
    assert.equal(segment!.referenceBindings[0].subjectId, "SUB-1", "同时补齐主体身份");
    assert.equal(segment!.referenceBindings[0].pictureBindingId, "PB-NEW", "投影要落到被选中的服装绑定，而不是停在默认身份绑定");
    assert.deepEqual(segment!.referenceBindings[0].picturePurpose, ["clothing"], "参考绑定应带服装用途");
});

test("source projection replaces one outfit slot and keeps the effective Picture list stable on replay", () => {
    const data = structuredClone(twoSceneProduction) as any;
    const lookId = "picture:SUB-1:clip:look:image%3Anew";
    const subject = { id: "SUB-1", kind: "character", entityRef: { id: "CHAR" }, pictureBindings: [
        { id: lookId, assetId: "actor", sourceNode: { nodeId: "CHAR" }, selection: { mode: "selected_result", resultId: "CHAR:character-image:image:new" }, provides: ["clothing"] },
    ] };
    data.director.source.subject_registry = [subject];
    data.director.source.segments[0] = { id: "CLIP_A", mode: "Ref2VA", referenceOverrides: {
        mode: "auto", lookOverrides: [{ subjectId: "SUB-1", fromStorageKey: "image:old", toStorageKey: "image:new" }],
    } };
    const binding = (id: string, storageKey: string, fields = {}) => ({
        id, assetId: id, label: id, storageKey, mediaType: "image", enabled: true, usage: "reference", role: "other", ...fields,
    });
    const existing = {
        id: "clip-a", prompt: "Actor <Picture 1>, guest <Picture 2>, room <Picture 3>.",
        referenceBindings: [
            binding("actor-old", "image:old", { subjectId: "SUB-1", groupId: "ACTOR", outfitId: "old", sourceNodeId: "CHAR" }),
            binding("guest", "image:old", { subjectId: "SUB-2" }),
            binding("room", "image:room", { role: "scene" }),
            binding("new-snapshot", "image:new", { pictureBindingId: lookId }),
        ],
        referenceOrder: ["actor-old", "guest", "room", "new-snapshot"],
        h3CharacterGroups: { ACTOR: { id: "ACTOR", subjectId: "SUB-1", characterNodeId: "CHAR", outfitEnabled: true, outfits: [
            { id: "old", storageKey: "image:old", enabled: true },
            { id: "new", storageKey: "image:new", enabled: true },
        ] } },
    };
    const group = { id: "CLIP_A", nodeId: "H3-A", shotIds: [] } as any;
    const canvas = project(h3Node("H3-A", "SC-A", []));
    const snapshot = structuredClone(existing);
    const next = sourceDirectSegment(canvas, data, group, "clip-a", existing, {}, false)!;
    assert.deepEqual(next.referenceBindings.map((ref: any) => [ref.id, ref.storageKey]), [
        ["actor-old", "image:new"], ["guest", "image:old"], ["room", "image:room"],
    ]);
    assert.deepEqual(next.referenceOrder, ["actor-old", "guest", "room"]);
    assert.deepEqual(next.h3CharacterGroups.ACTOR.outfits.map((outfit: any) => [outfit.id, outfit.enabled]), [["old", false], ["new", true]]);
    assert.deepEqual(compileReferenceSubmission(canvas, next).references.map(({ storageKey, token }) => [storageKey, token]), [
        ["image:new", "<Picture 1>"], ["image:old", "<Picture 2>"], ["image:room", "<Picture 3>"],
    ]);
    assert.deepEqual(refsForSubmission(next as any).map(ref => ref.storageKey), ["image:new", "image:old", "image:room"]);
    assert.deepEqual(sourceDirectSegment(canvas, data, group, "clip-a", next, {}, false), next);
    data.director.source.segments[0].referenceOverrides = {
        ...data.director.source.segments[0].referenceOverrides, mode: "manual", disabled: ["actor-old"],
    };
    const disabled = productionClipProjection(canvas, data, group, "clip-a", next).segment!;
    assert.deepEqual(compileReferenceSubmission(canvas, disabled).references.map(ref => ref.storageKey), ["image:old", "image:room"],
        "an explicit disable still wins over selecting the replacement outfit");
    assert.deepEqual(existing, snapshot, "projection is not allowed to mutate the prior Clip or its source catalog");
});

test("reapplying a compiled Clip preserves distinct same-file roles and their authored Picture order", () => {
    const data = structuredClone(twoSceneProduction);
    data.shots = [{ id: "SH-A", title: "A" }];
    data.director.source.segments[0].mode = "Ref2VA";
    const group = data.clipGroups[0];
    const prompt = "subject_definitions:\n<Subject 1> Room in <Picture 1>.\nsummary:\nUse <Picture 3> for staging. <Picture 2> shows the prop.";
    const hash = createHash("sha256").update(prompt).digest("hex");
    data.director.sourceHash = "a".repeat(64);
    data.director.engine = { compilerHash: "" };
    data.director.boundaries = [];
    data.director.artifacts = [{ id: "compiled-same-file", kind: "h3", targetId: group.id, status: "ready",
        sha256: hash, sourceHash: data.director.sourceHash, prompt,
        receipt: { sourceHash: data.director.sourceHash, promptHash: hash },
        references: [
            { bindingId: "room", label: "<Picture 1>", nodeId: "shared", role: "scene", storageKey: "image:same" },
            { bindingId: "prop", label: "<Picture 2>", nodeId: "prop", role: "prop", storageKey: "image:prop" },
            { bindingId: "blocking", label: "<Picture 3>", nodeId: "shared", role: "blocking", storageKey: "image:same" },
        ],
    }];
    const canvas = project(h3Node("H3-A", "SC-A", []));
    const created = productionClipProjection(canvas, data, group, "clip-a", undefined, true);
    assert.equal(created.result.status, "ready", JSON.stringify(created.result));
    const original = created.segment!;
    assert.deepEqual(compileReferenceSubmission(canvas, original).references.map(ref => ref.id), ["room", "prop", "blocking"]);
    const updated = productionClipProjection(canvas, data, group, "clip-a", original, true);
    assert.equal(updated.result.status, "ready", JSON.stringify(updated.result));
    assert.deepEqual(compileReferenceSubmission(canvas, updated.segment!).references.map(ref => [ref.id, ref.ordinal]), [
        ["room", 1], ["prop", 2], ["blocking", 3],
    ]);
    assert.equal(updated.segment!.prompt, original.prompt);
    assert.deepEqual(refsForSubmission(updated.segment! as any).map(ref => ref.storageKey), ["image:same", "image:prop", "image:same"]);
});

test("applying a compiled look uses the explicit media for both the prompt and the character group", () => {
    const data = structuredClone(twoSceneProduction) as any;
    const lookId = "picture:SUB-1:clip:look:image%3Anew";
    const picture = (id: string, selection: Record<string, unknown>) =>
        ({ id, assetId: "actor", sourceNode: { nodeId: "CHAR" }, selection, provides: ["identity"] });
    const prompt = "subject_definitions:\n<Subject 1> Actor is from <Picture 1>.\n\nsummary:\nA scene.\n\ndetailed_description:\n<Picture 1> Actor, <Picture 2> guest, <Picture 3> room.\n\noverall_soundscape:\nNone.\n\nnon_diegetic_music:\nNone.";
    const hash = createHash("sha256").update(prompt).digest("hex");
    const group = data.clipGroups[0];
    const source = data.director.source;
    data.shots = [{ id: "SH-A", title: "A" }];
    Object.assign(source, { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
        subject_registry: [{ id: "SUB-1", kind: "character", entityRef: { id: "CHAR" }, pictureBindings: [
            picture("old", { mode: "node_selection" }), picture(lookId, { mode: "selected_result", resultId: "CHAR:character-image:image:new" }),
        ] }],
    });
    source.shots[0].subject_usages = [{ subjectId: "SUB-1", presentation: "visible", pictureBindingMode: "explicit", pictureBindingIds: [lookId] }];
    source.segments[0] = { id: "CLIP_A", shot_ids: ["SH-A"], mode: "Ref2VA", referenceOverrides: { mode: "auto",
        lookOverrides: [{ subjectId: "SUB-1", fromStorageKey: "image:old", toStorageKey: "image:new" }] } };
    data.director.sourceHash = "a".repeat(64);
    data.director.engine = { compilerHash: "" };
    data.director.boundaries = [];
    data.director.artifacts = [{ id: "compiled", kind: "h3", targetId: group.id, status: "ready", sha256: hash,
        sourceHash: data.director.sourceHash, prompt, receipt: { sourceHash: data.director.sourceHash, promptHash: hash },
        references: [
            { label: "<Picture 1>", nodeId: "CHAR", assetId: "actor", subjectId: "SUB-1", role: "other", storageKey: "image:new" },
            { label: "<Picture 2>", role: "reference", storageKey: "image:guest" },
            { label: "<Picture 3>", role: "environment", storageKey: "image:room" },
        ],
    }];
    const catalog = [
        { storageKey: "image:old", url: "/old.png", outfit: "Default", fromChapter: 1, toChapter: 10 },
        { storageKey: "image:new", url: "/new.png", outfit: "Chosen" },
    ];
    const canvas = project(h3Node("H3-A", "SC-A", []), { id: "CHAR", type: "character", metadata: { characterImages: catalog, characterPrimaryIndex: 0, characterAssetId: "actor" } });
    const existing = { ...projectedClip("clip-a", "CLIP_A"), resultStorageKey: "video:previous", referenceBindings: [
        { id: "stale-extra", assetId: "actor", subjectId: "SUB-1", storageKey: "image:new", role: "other", mediaType: "image", enabled: true },
    ], h3CharacterGroups: { ACTOR: { id: "ACTOR", subjectId: "SUB-1", characterNodeId: "CHAR", outfits: [
        { id: "old", storageKey: "image:old", enabled: true },
        { id: "new", storageKey: "image:new", enabled: true },
    ] } } };
    const old = structuredClone(existing);
    const beforeCatalog = structuredClone(catalog);
    const projected = productionClipProjection(canvas, data, group, existing.id, existing, true, {}, undefined, [3]);
    assert.equal(projected.result.status, "ready", JSON.stringify(projected.result));
    assert.equal(projected.result.referenceCount, 3, JSON.stringify({ refs: projected.segment?.referenceBindings, groups: projected.segment?.h3CharacterGroups, diagnostics: projected.result.diagnostics }));
    const segment = projected.segment!;
    const effective = compileReferenceSubmission(canvas, segment);
    assert.deepEqual(effective.references.map(({ storageKey, token }) => [storageKey, token]), [
        ["image:new", "<Picture 1>"], ["image:guest", "<Picture 2>"], ["image:room", "<Picture 3>"],
    ]);
    assert.match(effective.compiledPrompt, /<Subject 1> Actor is from <Picture 1>/);
    assert.doesNotMatch(effective.compiledPrompt, /<Picture 4>/);
    assert.deepEqual(effective.issues.filter(issue => issue.code === "duplicate_reference_media" || issue.code === "prompt_reference_identity_unused"), []);
    assert.deepEqual(refsForSubmission(segment as any).map(ref => ref.storageKey), ["image:new", "image:guest", "image:room"]);
    assert.equal(segment.referenceBindings.filter((ref: any) => ref.storageKey === "image:new").length, 1);
    assert.equal(segment.referenceBindings.find((ref: any) => ref.storageKey === "image:new").groupId !== undefined, true);
    assert.equal(segment.inputOutdated, true, "an archived video is marked outdated without deleting it");
    assert.deepEqual(existing, old);
    assert.deepEqual(catalog, beforeCatalog);
});

test("重拆镜后新段即使源稿不存绑定，也按镜头结构化引用现算真实参考图", () => {
    const data = structuredClone(twoSceneProduction);
    const shots = (data.director.source.shots || []) as Array<Record<string, any>>;
    const first = shots[0];
    data.director.source.asset_plan = [
        { id: "AC-SCENE", kind: "scene", entity_id: "SC-1", asset_name: "场景" },
        { id: "AC-CHAR", kind: "character", entity_id: "CH-1", asset_name: "角色" },
    ];
    data.director.source.character_registry = [{ id: "CH-1", name: "角色" }];
    first.scene_id = "SC-1";
    first.characters = [{ id: "CH-1" }];
    data.director.source.segments[0] = { id: "CLIP_A", shot_ids: [String(first.id)], mode: "ref2va", referenceBindings: [] };
    data.director.assets = {
        "AC-SCENE": { storageKey: "image:scene-key", status: "generated" },
        "AC-CHAR": { storageKey: "image:char-key", status: "generated" },
    };
    const segment = sourceDirectSegment(project(h3Node("H3-A", "SC-A", [])), data as any,
        { id: "CLIP_A", nodeId: "H3-A", shotIds: [String(first.id)] } as any, "clip-new", undefined, {}, true);
    assert.ok(segment, "应产出段");
    const keys = (segment!.referenceBindings || []).map((binding: any) => binding.storageKey).sort();
    assert.deepEqual(keys, ["image:char-key", "image:scene-key"], "场景与角色都进段，不再只剩一张或零张");
    assert.equal(segment!.prompt, "", "仍不伪造提示词");
});

test("源稿为空时不覆盖画布段：保护未经改编的剧集（ep3 安全）", () => {
    // source.segments 的 CLIP_A 段 prompt/bindings 全空；编译产物也空。
    const data = structuredClone(twoSceneProduction);
    data.director.source.segments[0] = { id: "CLIP_A", mode: "Ref2VA", prompt: "", referenceBindings: [] };
    data.director.boundaries = [];
    // 画布上保留一条字段齐全的旧段（模拟 ep3 编译时代数据）。
    const rich = { ...projectedClip("clip-a", "CLIP_A"), prompt: "compiled prompt", tailFrameContinuation: true,
        referenceBindings: [{ id: "rb-old", storageKey: "image:old" }] };
    const current = project(h3Node("H3-A", "SC-A", [rich]));
    const result = clipInputOperations(current, data, layout, {}, new Set(["CLIP_A"]));
    assert.equal(result.referenceSync.find(s => s.targetId === "CLIP_A")?.status, "blocked", "源稿空应保持 blocked");
    const overwrites = kinds(result.operations, "update_h3_segment").filter(op =>
        Object.hasOwn(op.patch || {}, "prompt") || Object.hasOwn(op.patch || {}, "tailFrameContinuation") || Object.hasOwn(op.patch || {}, "referenceBindings"));
    assert.equal(overwrites.length, 0, "不得用空壳覆盖画布段的 prompt/尾帧/参考图现状");
});

test("投影不刷新提示词出处：镜头改过之后，画布段的 promptSourceHash 仍是写稿时的源哈希", () => {
    const data = structuredClone(twoSceneProduction);
    // 镜头被改：当前源稿哈希已经和写提示词时不同。
    data.director.sourceHash = "hash-after-shot-edit";
    data.director.source.segments[0] = { id: "CLIP_A", mode: "Ref2VA", duration: 4,
        referenceBindings: [{ id: "rb-1", assetId: "scene-1", mediaType: "image", storageKey: "image:scene", enabled: true, order: 0 }] };
    const authored = { ...projectedClip("clip-a", "CLIP_A"), prompt: "写这段提示词时的旧稿", promptSourceHash: "hash-when-authored" };
    const result = clipInputOperations(project(h3Node("H3-A", "SC-A", [authored])), data, layout, {}, new Set(["CLIP_A"]));
    const patch = kinds(result.operations, "update_h3_segment").find(op => op.segmentId === "clip-a");
    assert.ok(patch, "应产出画布段更新");
    assert.equal(patch.patch.promptSourceHash, "hash-when-authored", "出处不能被 live 源哈希刷成最新，否则旧稿永远显示正常");
});

test("老数据没有提示词出处时补一次基线，不制造假过期", () => {
    const data = structuredClone(twoSceneProduction);
    data.director.sourceHash = "hash-now";
    data.director.source.segments[0] = { id: "CLIP_A", mode: "Ref2VA", duration: 4,
        referenceBindings: [{ id: "rb-1", assetId: "scene-1", mediaType: "image", storageKey: "image:scene", enabled: true, order: 0 }] };
    const legacy = { ...projectedClip("clip-a", "CLIP_A"), prompt: "编译时代留下的提示词" };
    const result = clipInputOperations(project(h3Node("H3-A", "SC-A", [legacy])), data, layout, {}, new Set(["CLIP_A"]));
    const patch = kinds(result.operations, "update_h3_segment").find(op => op.segmentId === "clip-a");
    assert.ok(patch, "应产出画布段更新");
    assert.equal(patch.patch.promptSourceHash, "hash-now", "缺出处时以本次投影为基线；之后镜头再改才会过期");
});

test("a Clip row carried by a node copied from another episode still binds and re-claims its owner", () => {
    const foreign = { id: "H3-OLD", type: "minimax-h3:video", metadata: {
        productionOwnerKind: "episode", productionOwnerId: "EP-OTHER", productionSceneId: "SC-A",
        segments: [projectedClip("clip-a", "CLIP_A")],
    } };
    const result = clipInputOperations(project(foreign), onlyClipA, layout);
    assert.deepEqual(kinds(result.operations, "update_node").map(operation => [operation.id, operation.metadata.productionOwnerId]), [["H3-OLD", OWNER.id]],
        "a node carrying only this production's Clips is re-claimed for its real owner");
    assert.equal(result.referenceSync.length, 1, "the Clip must be evaluated instead of being silently skipped");
    assert.equal(result.referenceSync[0].targetId, "CLIP_A");
});

test("claimable Clip nodes resolve a migration copy through the layout assignment", () => {
    const row = (id: string, targetId: string) => ({ id, productionClipProjection: { targetId } });
    const stale = { id: "H3-OLD", type: "minimax-h3:video", metadata: {
        productionOwnerKind: "episode", productionOwnerId: OWNER.id, productionSceneId: "SC-STALE", segments: [row("clip-old", "CLIP_A")],
    } };
    const live = { id: "H3-A", type: "minimax-h3:video", metadata: {
        productionOwnerKind: "episode", productionOwnerId: OWNER.id, productionSceneId: "SC-A", segments: [row("clip-a", "CLIP_A")],
    } };
    const data = { ...onlyClipA, clipGroups: [{ id: "CLIP_A", shotIds: ["SH-A"] }] };
    const claim = claimableProductionClipNodes({ nodes: [stale, live] } as any, data as any, OWNER, new Set(["H3-A"]));
    assert.equal(claim.nodeByTarget.get("CLIP_A"), "H3-A", "the node the layout assigns wins over the migration copy");
    assert.deepEqual(claim.ownershipOperations, [], "an already-owned node must not be rewritten");
    const unassigned = claimableProductionClipNodes({ nodes: [stale, live] } as any, data as any, OWNER);
    assert.equal(unassigned.nodeByTarget.has("CLIP_A"), false, "without a layout assignment the duplicate stays unresolved instead of guessing");
});

test("committed reference permutations rebase Picture tags by authored binding, not by media or role", () => {
    const ids = ["environment", "blocking", "prop"];
    const permute = (values: string[]): string[][] => values.length < 2 ? [values]
        : values.flatMap((item, index) => permute(values.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
    const refs = ids.map((id, i) => ({
        id, assetId: id, label: id, role: ["scene", "blocking", "prop"][i], mediaType: "image", storageKey: i < 2 ? "image:same" : "image:prop", enabled: true,
    }));
    const segment = { prompt: "<Picture 1> 环境 / <Picture 2> 站位 / <Picture 3> 道具", referenceBindings: refs, referenceOrder: ids };
    for (const referenceOrder of permute(ids)) {
        const expected = ids.map(id => referenceOrder.indexOf(id) + 1);
        assert.equal(remapEditedClipPictureTags({}, segment, { ...segment, referenceOrder }),
            "<Picture " + expected[0] + "> 环境 / <Picture " + expected[1] + "> 站位 / <Picture " + expected[2] + "> 道具");
    }
});

test("refreshing shared pictures preserves Clip-local selection and submitted Picture order", () => {
    const source = { sourceProjectId: "assets", sourceNodeId: "original" };
    const actor = { id: "actor", type: "character", title: "Actor", metadata: { sharedAssetReference: source,
        characterImages: [{ storageKey: "image:active-new", outfit: "Active" }, { storageKey: "image:off-new", outfit: "Off" }],
    } };
    const row = (id: string, outfitId: string, label: string, storageKey: string, enabled: boolean) => ({
        id, groupId: "actor", outfitId, sourceNodeId: "actor", mediaType: "image", role: "character_identity", label, storageKey, enabled,
    });
    const active = row("slot-active", "active", "Active", "", true);
    // A stale enabled snapshot must not override a disabled group outfit.
    const off = row("slot-off", "off", "Off", "image:off-old", true);
    const scene = { id: "room", assetId: "scene", subjectId: "scene", mediaType: "image", role: "environment", storageKey: "image:room", enabled: true };
    const segment = { id: "clip", referenceOrder: ["room", "slot-active", "slot-off"], referenceBindings: [active, off, scene],
        h3CharacterGroups: { actor: { id: "actor", characterNodeId: "actor", characterName: "Actor", enabled: true,
            outfits: [{ id: "active", name: "Active", storageKey: "", enabled: true },
                { id: "off", name: "Off", storageKey: "image:off-old", enabled: false }],
        } },
    };
    const canvas = { nodes: [actor, { id: "h3", type: "minimax-h3:workbench", metadata: { segments: [segment] } }] };
    const media = [{ nodeId: "actor", bindingId: "actor-picture", subjectId: "actor", assetId: "actor", resultId: "result", provides: ["identity"],
        defaultFor: ["identity"], storageKey: "image:active-new", url: "/active.png", mimeType: "image/png", name: "Active" }];
    const original = structuredClone(canvas);
    const operations = sharedAssetClipInputOperations(canvas, source, media);
    assert.equal(operations.length, 1);
    const next = (operations[0] as { patch: typeof segment }).patch;
    assert.deepEqual(next.referenceOrder, segment.referenceOrder);
    assert.deepEqual(next.h3CharacterGroups.actor.outfits.map(({ storageKey, enabled }) => [storageKey, enabled]), [
        ["image:active-new", true], ["image:off-new", false],
    ]);
    assert.deepEqual(compileReferenceSubmission(canvas, next).references.map(({ storageKey, token }) => [storageKey, token]), [
        ["image:room", "<Picture 1>"], ["image:active-new", "<Picture 2>"],
    ]);
    assert.deepEqual(canvas, original);
    const refreshed = { nodes: [actor, { ...canvas.nodes[1], metadata: { segments: [next] } }] };
    assert.deepEqual(sharedAssetClipInputOperations(refreshed, source, media), []);
});

test("shared-image refresh preserves two formal picture slots using the same media, but collapses ordinary aliases", () => {
    const source = { sourceProjectId: "library", sourceNodeId: "original" };
    const actor = { id: "actor", type: "character", metadata: { sharedAssetReference: source,
        characterImages: [{ storageKey: "image:white", outfit: "White robe" }] } };
    const binding = (id: string, fields: Record<string, any>) => ({ id, assetId: "white", role: "character_turnaround",
        sourceNodeId: "actor", mediaType: "image", enabled: true, storageKey: "image:white", label: "White robe", ...fields });
    const refs = [binding("loan", { subjectId: "HOST", pictureBindingId: "borrowed" }),
        binding("original", { subjectId: "LENDER", pictureBindingId: "lender-own" }),
        ...["room", "old-room"].map(id => binding(id, { assetId: "room", sourceNodeId: "room", role: "environment", storageKey: "image:room" }))];
    const segment = { id: "clip", referenceOrder: refs.map(row => row.id), referenceBindings: refs };
    const canvas = { nodes: [actor, { id: "h3", type: "minimax-h3:workbench", metadata: { segments: [segment] } }] };
    const media = [{ nodeId: "actor", bindingId: "borrowed", subjectId: "HOST", assetId: "white", resultId: "r", provides: ["clothing"],
        defaultFor: [], storageKey: "image:white", url: "/new.png", mimeType: "image/png", name: "White robe" }];
    const [op] = sharedAssetClipInputOperations(canvas, source, media);
    const patch = (op as { patch: Record<string, any> }).patch;
    assert.deepEqual(patch.referenceBindings.map((row: any) => row.id), ["loan", "original", "room"]);
    assert.deepEqual(compileReferenceSubmission(canvas, patch).references.map(ref => [ref.token, ref.storageKey, ref.subjectId]), [
        ["<Picture 1>", "image:white", "HOST"], ["<Picture 2>", "image:white", "LENDER"], ["<Picture 3>", "image:room", undefined],
    ]);
});

test("empty Clip source projection drops the obsolete black-gold snapshot before H3 assigns Picture tags", () => {
    const group = { id: "CLIP_A", nodeId: "H3-A", shotIds: ["S"] } as any;
    const source = { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, fps_num: 24, fps_den: 1,
        segments: [{ id: "CLIP_A", mode: "Ref2VA", referenceOverrides: { lookOverrides: [], additions: [{ id: "manual-add" }] } }],
        shots: [{ id: "S", duration_frames: 24, scene_id: "ROOM", characters: ["HOST-NODE"], subject_usages: [{
            subjectId: "HOST", presentation: "visible", pictureBindingMode: "explicit", pictureBindingIds: ["borrow-white"], referencePurpose: ["clothing"],
        }] }],
        asset_plan: [
            { id: "black", kind: "character", entity_id: "HOST-NODE" },
            { id: "white", kind: "character", entity_id: "LENDER-NODE" },
            { id: "room", kind: "scene", entity_id: "ROOM" },
        ],
        subject_registry: [{ id: "HOST", kind: "character", entityRef: { id: "HOST-NODE" }, pictureBindings: [
            { id: "default-black", assetId: "black", sourceNode: { nodeId: "HOST-NODE" }, provides: ["identity"] },
            { id: "borrow-white", assetId: "white", sourceNode: { nodeId: "LENDER-NODE" }, provides: ["clothing"] },
        ] }],
    };
    const data = { settings: {}, director: { source, assets: {
        black: { storageKey: "image:black" }, white: { storageKey: "image:white" }, room: { storageKey: "image:room" },
    }, boundaries: [] } } as any;
    const manualGroup = { id: "independent", characterNodeId: "manual-node", subjectId: "manual",
        outfitEnabled: true, outfits: [{ id: "manual-outfit", storageKey: "image:manual-outfit", enabled: true }] };
    const existing = { h3CharacterGroups: { independent: manualGroup }, id: "clip-a", prompt: "", referenceOrder: ["stale"], referenceBindings: [
        { id: "stale", assetId: "black", subjectId: "HOST", pictureBindingId: "default-black", sourceNodeId: "HOST-NODE",
            storageKey: "image:black", role: "character_identity", mediaType: "image", enabled: true },
        { id: "legacy", assetId: "black", role: "character_identity", mediaType: "image", enabled: true, storageKey: "image:black-old" },
        { id: "manual-add", assetId: "black", role: "character_identity", mediaType: "image", enabled: true, storageKey: "image:manual-add" },
        { id: "manual-other", assetId: "black", role: "other", mediaType: "image", enabled: true, storageKey: "image:manual-other" },
    ] };
    const canvas = project(h3Node("H3-A", "SC-A", []));
    const clip = sourceDirectSegment(canvas, data, group, "clip-a", existing, {}, true)!;
    assert.deepEqual(clip.referenceBindings.map((row: any) => [row.storageKey, row.subjectId, row.pictureBindingId]), [
        ["image:room", undefined, undefined], ["image:white", "HOST", "borrow-white"],
        ["image:manual-add", undefined, undefined], ["image:manual-other", undefined, undefined],
    ]);
    assert.deepEqual(clip.h3CharacterGroups.independent, manualGroup);
    assert.deepEqual(compileReferenceSubmission(canvas, clip).references.map(({ storageKey, token }) => [storageKey, token]),
        [["image:room", "<Picture 1>"], ["image:white", "<Picture 2>"], ["image:manual-add", "<Picture 3>"],
            ["image:manual-other", "<Picture 4>"], ["image:manual-outfit", "<Picture 5>"]]);
});

test("outfit reconciliation uses formal picture identity before same node and media", () => {
    const groups = { lender: { id: "lender", subjectId: "LENDER", characterNodeId: "white-node", outfits: [
        { id: "lender-outfit", pictureBindingId: "lender-portrait", storageKey: "image:white" },
        { id: "legacy-lender", storageKey: "image:white", enabled: false },
    ] }, host: { id: "host", subjectId: "HOST", characterNodeId: "white-node", outfits: [
        { id: "host-outfit", pictureBindingId: "borrow-white", storageKey: "image:white" },
    ] } };
    const refs = [{ id: "loan", assetId: "white", role: "character_turnaround", mediaType: "image", enabled: true, subjectId: "HOST", pictureBindingId: "borrow-white", sourceNodeId: "white-node", storageKey: "image:white" }];
    const result = reconcileCharacterGroupOutfitSelection(groups, refs) as Record<string, any>;
    assert.equal(result.host.outfits[0].enabled, true);
    assert.equal(result.lender.outfits[0].enabled, false);
    assert.equal(result.lender.outfits[1].enabled, false);
    const submission = compileReferenceSubmission({ nodes: [] }, { taskMode: "ref2va", referenceBindings: refs, h3CharacterGroups: result });
    assert.deepEqual(submission.references.map(ref => [ref.token, ref.subjectId, ref.storageKey]),
        [["<Picture 1>", "HOST", "image:white"]]);
});

test("H3 submission keeps a pinned borrowed outfit when the reference catalog points at another cover", () => {
    const canvas = { nodes: [{ id: "lender-node", type: "character" }], referenceCatalog: [
        { id: "asset-white", name: "lender", storageKey: "image:lender-cover", mediaType: "image", sourceNodeId: "lender-node" },
    ] };
    const clip = { taskMode: "ref2va", referenceOrder: ["loan"], referenceBindings: [
        { id: "loan", assetId: "asset-white", subjectId: "host", pictureBindingId: "disguise-yueqin",
            sourceNodeId: "lender-node", role: "character_turnaround", mediaType: "image", enabled: true,
            label: "<Picture 1>", storageKey: "image:white", resultSelectionPolicy: { mode: "selected_result", resultId: "lender-node:character-image:image:white" } },
    ] };
    const result = compileReferenceSubmission(canvas, clip);
    assert.deepEqual(result.references.map(row => [row.storageKey, row.subjectId, row.pictureBindingId, row.token]), [
        ["image:white", "host", "disguise-yueqin", "<Picture 1>"],
    ]);
});

test("legacy per-asset order and disabled policy targets only an unambiguous current formal slot", () => {
    const oldId = stableReferenceId("binding", "clip:asset");
    const manual = [{ id: "clip", referenceOverrides: { mode: "manual", order: [oldId, "scene"], disabled: [oldId] } }];
    const scene = { id: "scene", assetId: "scene-asset", storageKey: "image:scene" };
    const picture = (id: string) => ({ id, assetId: "asset", subjectId: "host", pictureBindingId: id, storageKey: "image:" + id });
    const project = (rows: Array<Record<string, any>>) =>
        applySegmentReferenceOverrides({ referenceBindings: [scene, ...rows] }, manual, "clip").referenceBindings
            .map((b: Record<string, any>) => [b.id, b.enabled]);
    assert.deepEqual(project([picture("borrow")]), [["borrow", false], ["scene", true]]);
    assert.deepEqual(project([picture("borrow"), picture("alt")]), [["scene", true], ["borrow", true], ["alt", true]]);
    assert.deepEqual(project([picture("borrow"), { ...scene, id: oldId, assetId: "asset" }]), [
        [oldId, false], ["scene", true], ["borrow", true],
    ]);
});

test("Shot looks project effective Pictures without inserting catalog descriptions into authored text", () => {
    const data = structuredClone(twoSceneProduction) as any;
    const source = data.director.source, group = { id: "CLIP_A", nodeId: "H3-A", shotIds: ["S1", "S2"] } as any;
    const images = ["base", "red", "blue"].map(key => ({ storageKey: "image:" + key, url: "/" + key + ".png", outfit: key, outfitDescription: key + " coat" }));
    const canvas = project(h3Node("H3-A", "SC-A", []), {id:"CHAR", type:"character", metadata:{characterImages:images, characterAssetId:"actor"}});
    Object.assign(source, { version:2, prompt_assembly:{version:2}, ledger:{contract_version:2}, fps_num:24, fps_den:1,
        segments:[{id:"CLIP_A", mode:"Ref2VA", shot_ids:group.shotIds, referenceOverrides:{mode:"auto",lookOverrides:[{subjectId:"P",fromStorageKey:"image:red",toStorageKey:"image:blue"}]}}],
        subject_registry:[{id:"P",kind:"character",entityRef:{id:"CHAR",kind:"character"},pictureBindings: images.map(({outfit,storageKey}) => ({
            id:outfit,assetId:"actor",sourceNode:{nodeId:"CHAR"},provides:["clothing"],
            selection:{mode:"selected_result",resultId:"CHAR:character-image:"+storageKey},
        }))}], asset_plan:[{id:"actor",kind:"character",entity_id:"CHAR"}],
        shots:group.shotIds.map((id: string,i: number) => ({id,duration_frames:48,subject_usages:[{subjectId:"P",presentation:"visible",
            pictureBindingMode:"explicit",pictureBindingIds:[i?"blue":"red"],referencePurpose:["clothing"]}]})),
    });
    const existing = { id:"clip", prompt:"detailed_description:\nThe actor turns.\n", referenceBindings:[{
        id:"stale",assetId:"actor",pictureBindingId:"base",sourceNodeId:"CHAR",subjectId:"P",role:"other",mediaType:"image",storageKey:"image:base",enabled:true,
    }] };
    const compile = (prior: Record<string,any>) => {
        const { segment, result } = productionClipProjection(canvas,data,group,"clip",prior);
        assert.ok(segment, JSON.stringify(result));
        return { segment, result, ...compileReferenceSubmission(canvas,segment) };
    };
    const first = compile(existing);
    assert.deepEqual(first.references.map(ref=>ref.storageKey),["image:red","image:blue"]);
    assert.deepEqual((Object.values(first.segment.h3CharacterGroups)[0] as any).outfits.filter((r:any)=>r.enabled).map((r:any)=>r.storageKey),["image:red","image:blue"]);
    assert.equal(first.compiledPrompt, existing.prompt);
    assert.deepEqual(first.issues.filter(issue=>issue.code==="shot_outfit_reference_mismatch"),[]);
    assert.equal(first.segment.prompt, existing.prompt);
    assert.equal(compile(first.segment).compiledPrompt,first.compiledPrompt);
    // Stable semantic values are compared against final submission order, not the old array index.
    const order = first.segment.referenceBindings.map((row: any) => row.id).reverse();
    source.segments[0].referenceOverrides = { mode: "manual", order, disabled: [] };
    const reversed = compile(first.segment);
    assert.deepEqual(reversed.references.map(ref => ref.storageKey), ["image:blue", "image:red"]);
    assert.equal(reversed.compiledPrompt, existing.prompt);
    source.segments[0].referenceOverrides.disabled = [order[0]];
    const disabled = compile(reversed.segment);
    assert.equal(disabled.result.status, "blocked");
    assert.ok(disabled.result.diagnostics.some(issue => issue.code === "REFERENCE_INVALID"));
    assert.deepEqual(disabled.references.map(ref => ref.storageKey), ["image:red"]);
    assert.ok(disabled.issues.some(issue => issue.severity === "error" && issue.code === "shot_outfit_reference_mismatch"));
    source.segments[0].referenceOverrides = { mode: "auto" };
    const stale = compile({ ...existing, prompt: "The old form is <Picture 1>." });
    assert.ok(stale.issues.some(issue => issue.severity === "error" && issue.code === "prompt_reference_identity_changed"));
    assert.ok(compile(stale.segment).issues.some(issue => issue.code === "prompt_reference_identity_changed"));
    assert.ok(!compile({ ...stale.segment, prompt: "A figure turns in the doorway." }).issues.some(issue => issue.code === "prompt_reference_identity_changed"));
    source.shots[0].subject_usages[0].pictureBindingIds=[];
    const changed = compile(first.segment);
    assert.deepEqual(changed.references.map(ref=>ref.storageKey),["image:blue"]);
    assert.doesNotMatch(changed.compiledPrompt,/Shot 1:|red coat/);
    assert.equal(changed.compiledPrompt, existing.prompt);
});

test("direct Clip projection ignores stale duration on both the source segment and canvas", () => {
    const data = structuredClone(twoSceneProduction);
    data.director.source.segments[0] = { ...data.director.source.segments[0], duration: 9, referenceOverrides: {} };
    data.director.source.shots[0].duration_frames = 120;
    const existing = { id: "clip-a", duration: 4, prompt: "saved", storyboardShots: [{ id: "SH-A", duration: 77 }] };
    const direct = sourceDirectSegment(project(h3Node("H3-A", "SC-A", [])), data,
        { ...data.clipGroups[0], shotIds: ["SH-B"] }, "clip-a", existing, {}, false)!;
    assert.equal(direct.sourceShotId, "SH-A");
    assert.equal(direct.duration, 5);
    assert.deepEqual(direct.storyboardShots, [{ id: "SH-A", duration: 5 }]);
    assert.equal(direct.prompt, existing.prompt);
});

test("formal reorder rebases both stable Subject mentions and Picture mentions, while removing an unused middle anchor consumes no Subject", () => {
    const refs = [
        { id: "river", label: "澜河河底", role: "scene", subjectId: "scene-river" },
        { id: "anchor", label: "开场", role: "keyframe", usage: "first_frame" },
        { id: "mu", label: "慕璃", role: "character_identity", subjectId: "char-mu" },
        { id: "lu", label: "陆沉", role: "character_identity", subjectId: "char-lu" },
    ].map(ref => ({ ...ref, assetId: ref.id, enabled: true, storageKey: `image:${ref.id}`, mediaType: "image" }));
    const prompt = "subject_definitions:\n<Subject 1> is 澜河河底 in <Picture 1>.\n<Subject 2> is 慕璃 in <Picture 3>.\n<Subject 3> is 陆沉 in <Picture 4>.\nsummary:\n<Subject 2> greets <Subject 3>.";
    const old = { prompt, referenceBindings: refs, referenceOrder: refs.map(ref => ref.id), productionClipProjection: { targetId: "formal" } };
    const next = { ...old, referenceBindings: refs.filter(ref => ref.id !== "anchor"), referenceOrder: ["river", "lu", "mu"] };
    const rebased = remapEditedClipPictureTags({}, old, next);
    assert.match(rebased, /<Subject 3> is 慕璃 in <Picture 3>/);
    assert.match(rebased, /<Subject 2> is 陆沉 in <Picture 2>/);
    assert.match(rebased, /<Subject 3> greets <Subject 2>/);
    assert.throws(() => remapEditedClipPictureTags({}, { ...old, prompt: prompt + " <Picture 2>" }, next), /CLIP_PICTURE_CONFLICT/);
});

// 回放 kC7FyrFtCFWmSLFQx_ZzG 寝殿护卫：旧共享手工行是 entity 基础 pictureBindingId，
// 角色组造型派生行是同一基础 id + `:outfit:` + encodeURIComponent(造型名)，同 storageKey/subject。
// 写回去重 dedupeReferenceSlotRows 必须把两者归并为同一槽，派生 groupId/outfitId 行优先。
test("dedupeReferenceSlotRows 归并旧 entity 行与 :outfit: 派生行为同一槽，派生组身份优先", () => {
    const media = "image:af8d0af9-f17a-4fe1-b722-c3e3a6f41c2b";
    const base = "picture:SUB-JILE-MASK-GUARD:kC7FyrFtCFWmSLFQx_ZzG:production-entity-b31750fdba15b1f7ea004d51";
    const derived = `${base}:outfit:${encodeURIComponent("黑袍灰铜面具")}`;
    const oldRow = {
        id: "binding-clxnla", assetId: "shared-f85717791ef3aa5bb0f397c3", label: "无五官面具护卫",
        role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image",
        storageKey: media, subjectId: "SUB-JILE-MASK-GUARD", pictureBindingId: base,
    };
    const groupRow = {
        id: "binding-1344yvg", assetId: "asset-xmbxzh", label: "无五官面具护卫 · 黑袍灰铜面具",
        role: "character_identity", tags: ["character-group"], enabled: true, usage: "reference", mediaType: "image",
        storageKey: media, subjectId: "SUB-JILE-MASK-GUARD", groupId: "character-group-asset-1kdpn2i",
        outfitId: "outfit-binding-1asy0hq", pictureBindingId: derived,
    };
    const out = dedupeReferenceSlotRows([oldRow, groupRow] as any);
    assert.equal(out.length, 1, `应归并为一条，实际 ${out.length}: ${out.map((r: any) => r.id).join(",")}`);
    const kept = out[0] as any;
    assert.equal(kept.groupId, "character-group-asset-1kdpn2i", "保留的是带 groupId 的派生权威行");
    assert.equal(kept.outfitId, "outfit-binding-1asy0hq");
    assert.equal(kept.subjectId, "SUB-JILE-MASK-GUARD");
    // winner（派生行）已有 label/pictureBindingId，不用旧行回填；保留派生 :outfit: 正式 id 与标签。
    assert.equal(kept.pictureBindingId, derived);
    assert.equal(kept.label, "无五官面具护卫 · 黑袍灰铜面具");
});

test("dedupeReferenceSlotRows 保留不同正式 owner，并让无 pictureBindingId 旧行并入唯一候选", () => {
    const media = "image:shared-formal";
    // 不同 subject + 不同 entity 正式 id 共用同一媒体（合法多 formal 图片 / 合影）：不合并。
    const a = { id: "a", assetId: "a", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: media, subjectId: "SUB-A", pictureBindingId: "picture:SUB-A:proj:entity-A" };
    const b = { id: "b", assetId: "b", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: media, subjectId: "SUB-B", pictureBindingId: "picture:SUB-B:proj:entity-B" };
    assert.equal(dedupeReferenceSlotRows([a, b] as any).length, 2);

    // 同 subject 但不同 entityNodeId（不同正式 owner）共用同一 storageKey：归一后基础前缀仍不同，不合并。
    const x = { ...a, id: "x", subjectId: "SUB-G", pictureBindingId: "picture:SUB-G:proj:entity-X" };
    const y = { ...b, id: "y", subjectId: "SUB-G", pictureBindingId: "picture:SUB-G:proj:entity-Y:outfit:z" };
    assert.equal(dedupeReferenceSlotRows([x, y] as any).length, 2);

    // 无 pictureBindingId 的旧快照行，同媒体同主体只有唯一 formal 候选时并入该 formal 槽（保留兜底）。
    const formal = {
        id: "formal", assetId: "f", role: "character_identity", tags: [], enabled: true, usage: "reference",
        mediaType: "image", storageKey: media, subjectId: "SUB-G", groupId: "g1", outfitId: "o1",
        label: "派生造型", pictureBindingId: `picture:SUB-G:proj:entity-G:outfit:${encodeURIComponent("袍")}`,
    };
    const legacy = { id: "legacy", assetId: "l", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: media, subjectId: "SUB-G" };
    const merged = dedupeReferenceSlotRows([formal, legacy] as any);
    assert.equal(merged.length, 1);
    assert.equal((merged[0] as any).id, "formal", "角色组派生行作为 winner 保留");
    assert.equal((merged[0] as any).groupId, "g1");
    assert.equal((merged[0] as any).pictureBindingId, formal.pictureBindingId);
});

test("a reminted picture row keeps its citation only when formal owner, binding and media uniquely match", () => {
    const scene = { id: "river", assetId: "river", role: "scene", label: "River", storageKey: "image:river", subjectId: "river", enabled: true, mediaType: "image" };
    const character = { id: "old-look-row", assetId: "look", role: "character_identity", label: "Mu Li", storageKey: "image:muli", subjectId: "muli", enabled: true, mediaType: "image", pictureBindingId: "formal-muli-look" };
    const draft = { prompt: "subject_definitions:\n<Subject 1> is River in <Picture 1>.\n<Subject 2> is Mu Li in <Picture 2>.\nsummary:\n<Subject 2> steps out.",
        productionClipProjection: { targetId: "formal" }, referenceBindings: [scene, character], referenceOrder: [scene.id, character.id] };
    const newRow = { ...character, id: "new-look-row" };
    const next = { ...draft, referenceBindings: [newRow, scene], referenceOrder: [newRow.id, scene.id] };
    assert.match(remapEditedClipPictureTags({}, draft, next), /<Subject 1> is Mu Li in <Picture 1>/);
    assert.throws(() => remapEditedClipPictureTags({}, draft, { ...next, referenceBindings: [{ ...newRow, subjectId: "other" }, scene] }), /CLIP_PICTURE_CONFLICT/);
    assert.throws(() => remapEditedClipPictureTags({}, draft, { ...next, referenceBindings: [{ ...newRow, storageKey: "image:other" }, scene] }), /CLIP_PICTURE_CONFLICT/);
});

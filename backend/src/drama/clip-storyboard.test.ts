import assert from "node:assert/strict";
import test from "node:test";
import { directorModules, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { replaceDirectorClipStoryboard, repartitionDirectorClips } from "./clip-storyboard.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { applySegmentReferenceOverrides } from "./clip-inputs.js";

function shot(id: string, storyOrder: number, timelineId = "main") {
    return { id, timeline_id: timelineId, story_order: storyOrder, duration_frames: 48, visual: id, subject_usages: [], keyframes: [], utterance_refs: [] };
}

function director(segmentGroups: Array<Record<string, any>>, shotCount = 4) {
    const source = {
        version: 2,
        prompt_assembly: { version: 2 }, project_id: "project", fps_num: 24, fps_den: 1,
        character_registry: [], scene_registry: [], subject_registry: [], utterances: [], asset_plan: [], asset_cards: [],
        shots: Array.from({ length: shotCount }, (_, index) => shot(`S${index + 1}`, index)),
        segments: segmentGroups,
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    return directorProductionSchema.parse({
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
        source, sourceHash: "b".repeat(64), modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    });
}

test("repartition preserves Shot order, duration and a shared execution profile", () => {
    const value = director([{ id: "C1", shot_ids: ["S1", "S2", "S3", "S4"], mode: "Ref2VA", styleTemplateId: null }]);
    const result = repartitionDirectorClips(value, { shotIds: ["S1", "S2", "S3", "S4"], segments: [
        { shot_ids: ["S1", "S2"] }, { shot_ids: ["S3", "S4"] },
    ] });
    const source = value.source as Record<string, any>;
    assert.equal(result.totalFrames, 192);
    assert.deepEqual(source.segments.map((item: any) => item.shot_ids), [["S1", "S2"], ["S3", "S4"]]);
    assert.ok(source.segments.every((item: any) => item.mode === "Ref2VA" && item.styleTemplateId === null));
    assert.deepEqual(source.shots.map((item: any) => item.id), ["S1", "S2", "S3", "S4"]);
});

test("different mode-selection prose does not create an execution-profile conflict", () => {
    const value = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "Read the listener reaction.", styleTemplateId: null },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "Show the speaker response.", styleTemplateId: null },
    ]);
    repartitionDirectorClips(value, { shotIds: ["S1", "S2", "S3", "S4"], segments: [{ shot_ids: ["S1", "S2", "S3", "S4"] }] });
    assert.equal((value.source.segments as any[]).length, 1);
    assert.equal((value.source.segments as any[])[0].mode, "Ref2VA");
});

test("Clip storyboard replacement supports Prompt v2 frame durations, reordering, and new Shot IDs", () => {
    const value = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", mode_lock: "Ref2VA", styleTemplateId: null },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "Ref2VA", mode_lock: "Ref2VA", styleTemplateId: null },
    ]);
    const original = (value.source as Record<string, any>).shots[1];
    const priorSegment = (value.source as Record<string, any>).segments[0];
    replaceDirectorClipStoryboard(value, { segmentId: "C1", segment: { ...priorSegment, shot_ids: ["S2", "S5"] }, shots: [
        { ...original, id: "S2", duration_frames: 24, story_order: 0 },
        { ...original, id: "S5", duration_frames: 72, story_order: 1, subject_usages: [], keyframes: [], utterance_refs: [] },
    ], shotInputs: { S2: { keyframePolicy: "none", assetIds: [] }, S5: { keyframePolicy: "none", assetIds: [] } } });
    const source = value.source as Record<string, any>;
    assert.deepEqual(source.segments[0].shot_ids, ["S2", "S5"]);
    assert.deepEqual(source.shots.map((shot: any) => [shot.id, shot.duration_frames, shot.story_order]), [["S2", 24, 0], ["S5", 72, 1], ["S3", 48, 2], ["S4", 48, 3]]);
});

test("patch 模式只改传入镜头，其余镜头与输入保持原值", () => {
    const value = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", mode_lock: "Ref2VA", styleTemplateId: null },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "Ref2VA", mode_lock: "Ref2VA", styleTemplateId: null },
    ]);
    (value as any).shotInputs = { S1: { keyframePolicy: "none", assetIds: [] }, S2: { keyframePolicy: "none", assetIds: [] } };
    const before = structuredClone((value.source as Record<string, any>).shots);
    replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, shots: [{ id: "S2", visual: "红绡反手扣住灯盏" }] });
    const source = value.source as Record<string, any>;
    assert.deepEqual(source.segments[0].shot_ids, ["S1", "S2"]);
    assert.equal(source.shots[0].visual, before[0].visual);
    assert.equal(source.shots[1].visual, "红绡反手扣住灯盏");
    assert.deepEqual(source.shots.map((shot: any) => shot.duration_frames), before.map((shot: any) => shot.duration_frames));
    assert.equal(Object.hasOwn((value as any).shotInputs, "S1"), true);
    assert.equal(Object.hasOwn((value as any).shotInputs, "S2"), true);
});

test("patch 模式的错误指出可用镜头与结构改动的替代入口", () => {
    const value = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", styleTemplateId: null },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "Ref2VA", styleTemplateId: null },
    ]);
    assert.throws(
        () => replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, shots: [{ id: "S9", visual: "x" }] }),
        error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_SHOT_UNKNOWN" && /S9/.test(item.message)),
    );
    assert.throws(
        () => replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, segment: { id: "C1", shot_ids: ["S1"] }, shots: [{ id: "S1", visual: "x" }] }),
        error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_PATCH_SEGMENT_CONFLICT"),
    );
    assert.throws(
        () => replaceDirectorClipStoryboard(value, { segmentId: "C1", shots: [{ id: "S1", visual: "x" }] }),
        error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_SEGMENT_REQUIRED"),
    );
});

test("repartition rejects gaps and requires an explicit existing profile when old Clip settings differ", () => {
    const gapped = director([{ id: "C1", shot_ids: ["S1", "S2", "S3", "S4"], mode: "Ref2VA" }]);
    assert.throws(() => repartitionDirectorClips(gapped, { shotIds: ["S1", "S2", "S3", "S4"], segments: [{ shot_ids: ["S1", "S3"] }, { shot_ids: ["S2", "S4"] }] }), error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_PARTITION_ORDER"));

    const profiles = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", styleTemplateId: null },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "I2VA", styleTemplateId: null },
    ]);
    assert.throws(() => repartitionDirectorClips(profiles, { shotIds: ["S1", "S2", "S3", "S4"], segments: [{ shot_ids: ["S1", "S2", "S3", "S4"] }] }), error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_EXECUTION_PROFILE_CONFLICT"));
    repartitionDirectorClips(profiles, { shotIds: ["S1", "S2", "S3", "S4"], segments: [{ shot_ids: ["S1", "S2", "S3", "S4"], executionProfileSourceId: "C2" }] });
    const source = profiles.source as Record<string, any>;
    assert.equal(source.segments[0].mode, "I2VA");
    assert.equal(source.segments[0].styleTemplateId, null);
    assert.equal(Object.hasOwn(source.segments[0], "executionProfileSourceId"), false);
});

test("adding and removing a boundary preserves shot audio and marks the archived final stale", () => {
    const ids = ["S1", "S2", "S3", "S4"];
    const audio = { id: "voice", role: "source_audio", label: "Voice", shotIds: ["S2", "S3"], mimeType: "audio/wav",
        sourceNode: { projectId: "project", nodeId: "voice-node" }, storageKey: "audio:voice", sha256: "b".repeat(64) };
    const value = director([{ id: "C1", shot_ids: ids, mode: "Ref2VA", audio_bindings: [audio] }]);
    value.workflow.finalResource = { storageKey: "video:old-final", stale: false };
    const shotsBefore = structuredClone(value.source.shots);
    const groups = () => (value.source as Record<string, any>).segments;
    repartitionDirectorClips(value, { shotIds: ids, segments: [{ shot_ids: ids.slice(0, 2) }, { shot_ids: ids.slice(2) }] });
    assert.deepEqual(groups().map((group: any) => group.audio_bindings), [[{ ...audio, shotIds: ["S2"] }], [{ ...audio, shotIds: ["S3"] }]]);
    assert.equal(value.boundaries.length, 1);
    assert.deepEqual(value.workflow.finalResource, { storageKey: "video:old-final", stale: true });
    repartitionDirectorClips(value, { shotIds: ids, segments: [{ shot_ids: ids }] });
    assert.deepEqual(groups()[0].audio_bindings, [audio]);
    assert.equal(value.boundaries.length, 0);
    assert.deepEqual(value.source.shots, shotsBefore);
});

test("locked Clips reject both a split and a merge atomically", () => {
    const ids = ["S1", "S2", "S3", "S4"], left = ids.slice(0, 2), right = ids.slice(2);
    const one = director([{ id: "C1", shot_ids: ids, mode: "Ref2VA", locked: true }]);
    const two = director([{ id: "C1", shot_ids: left, mode: "Ref2VA" }, { id: "C2", shot_ids: right, mode: "Ref2VA", locked: true }]);
    for (const [value, segments] of [[one, [{ shot_ids: left }, { shot_ids: right }]], [two, [{ shot_ids: ids }]]] as const) {
        const before = structuredClone(value);
        assert.throws(() => repartitionDirectorClips(value, { shotIds: ids, segments: [...segments] }),
            error => (error as any).diagnostics?.some((item: any) => item.code === "CLIP_LOCKED"));
        assert.deepEqual(value, before);
    }
});

test("splitting and remerging the middle Clip preserves both exterior transitions by Shot pair", () => {
    const leftShots = ["S1", "S2"], middleShots = ["S3", "S4", "S5", "S6"], rightShots = ["S7", "S8"];
    const value = director([
        { id: "A", shot_ids: leftShots },
        { id: "B", shot_ids: middleShots },
        { id: "C", shot_ids: rightShots },
    ], 8);
    const left = { from: "A", to: "B", tailFrame: false, motionContext: false, videoContinuation: false, reason: "硬切，不接续" };
    const right = { from: "B", to: "C", tailFrame: false, motionContext: true, videoContinuation: true, reason: "保留动作与视频接续" };
    value.boundaries = [left, right];
    const ids = () => (value.source.segments as Array<{id: string}>).map(clip => clip.id);
    repartitionDirectorClips(value, { shotIds: middleShots, segments: [
        { shot_ids: middleShots.slice(0, 2) }, { shot_ids: middleShots.slice(2) },
    ] });
    const [, first, second] = ids();
    assert.deepEqual(value.boundaries[0], { ...left, to: first });
    assert.deepEqual(value.boundaries[2], { ...right, from: second });
    assert.deepEqual(value.boundaries[1], {
        from: first, to: second, tailFrame: true, motionContext: false, videoContinuation: false,
        reason: "默认引用前段尾帧承接下一 Clip 的动作与场景状态；Motion Context 保持关闭。",
    });
    repartitionDirectorClips(value, { shotIds: middleShots, segments: [{ shot_ids: middleShots }] });
    const [, merged] = ids();
    assert.deepEqual(value.boundaries, [{ ...left, to: merged }, { ...right, from: merged }]);
});

const manualReference = (id: string, storageKey: string, role = "style") => ({
    id, assetId: id, label: id, role, mediaType: "image", storageKey, usage: "reference", enabled: true,
});

test("splitting keeps explicit references and exclusions, and rekeys the order and disabled Shot-derived slots", () => {
    const shots = ["S1", "S2", "S3", "S4"];
    const draft = director([{ id: "C1", shot_ids: shots, mode: "Ref2VA" }]);
    const source = draft.source as Record<string, any>;
    source.asset_plan = [
        { id: "scene", kind: "scene", asset_name: "Courtyard" },
        { id: "prop", kind: "prop", asset_name: "Lantern" },
        { id: "right", kind: "prop", asset_name: "Letter" },
    ];
    for (const id of ["scene", "prop", "right"]) draft.assets[id] = { status: "generated", version: "current", storageKey: "image:" + id };
    for (const id of shots) draft.shotInputs[id] = {
        keyframePolicy: "none", assetIds: id === "S4" ? ["prop", "right"] : ["prop"],
    };
    const old = deriveSegmentReferenceBindings(source, draft, "C1", shots, source.shots).bindings;
    const byAsset = new Map(old.map(binding => [binding.assetId, binding]));
    const mainProp = byAsset.get("prop")!, scene = byAsset.get("scene")!, right = byAsset.get("right")!;
    assert.ok(mainProp && scene && right);
    const style = manualReference("style", "image:fixed-style");
    source.segments[0].referenceOverrides = {
        mode: "manual", order: [style.id, mainProp.id, scene.id, right.id], disabled: [mainProp.id],
        additions: [style, ...old], excluded: [scene],
    };
    repartitionDirectorClips(draft, { shotIds: shots, segments: [{ shot_ids: shots.slice(0, 2) }, { shot_ids: shots.slice(2) }] });
    const children = draft.source.segments as any[];
    for (const [i, group] of children.entries()) {
        const derived = deriveSegmentReferenceBindings(draft.source, draft, group.id, group.shot_ids, source.shots).bindings;
        const prop = derived.find(binding => binding.assetId === "prop")!;
        assert.notEqual(prop.id, mainProp.id);
        assert.deepEqual(group.referenceOverrides.additions, [style], "the full H3 list must not pin derived snapshots into both children");
        assert.deepEqual(group.referenceOverrides.disabled, [prop.id]);
        const projected = applySegmentReferenceOverrides({ referenceBindings: derived }, children, group.id);
        assert.deepEqual(projected.referenceBindings.map((ref: any) => [ref.storageKey, ref.enabled]), [
            ["image:fixed-style", true], ["image:prop", false], ...(i ? [["image:right", true]] : []),
        ]);
    }
});

test("merging compatible policies preserves both sides, coalesces aliases and keeps each authored precedence", () => {
    const left = ["S1", "S2"], right = ["S3", "S4"], shots = [...left, ...right];
    const one = manualReference("a", "image:a"), other = manualReference("b", "image:b");
    const same = manualReference("x1", "image:shared"), alias = manualReference("x2", "image:shared");
    const excluded = manualReference("old", "image:scene-old", "scene");
    const draft = director([
        { id: "L", shot_ids: left, mode: "Ref2VA", referenceOverrides: { mode: "manual", order: ["a", "x1"], disabled: ["a"], additions: [one, same] } },
        { id: "R", shot_ids: right, mode: "Ref2VA", referenceOverrides: { mode: "manual", order: ["x2", "b"], disabled: ["b"], additions: [alias, other], excluded: [excluded] } },
    ]);
    repartitionDirectorClips(draft, { shotIds: shots, segments: [{ shot_ids: shots }] });
    const [group] = draft.source.segments as any[];
    assert.deepEqual(group.referenceOverrides, {
        mode: "manual", order: ["a", "x1", "b"], disabled: ["a", "b"], additions: [one, same, other], excluded: [excluded],
    });
});

test("incompatible Clip reference choices reject the entire merge without changing either source", () => {
    const left = ["S1", "S2"], right = ["S3", "S4"], shots = [...left, ...right];
    const a = manualReference("a", "image:a"), b = manualReference("b", "image:b");
    const base = { mode: "manual", order: ["a", "b"], disabled: [], additions: [a, b] };
    for (const changed of [
        { ...base, order: ["b", "a"] },
        { ...base, disabled: ["a"] },
        { ...base, additions: [manualReference("a", "image:different"), b] },
        { ...base, order: ["b"], additions: [b], excluded: [a] },
    ]) {
        const draft = director([
            { id: "L", shot_ids: left, mode: "Ref2VA", referenceOverrides: base },
            { id: "R", shot_ids: right, mode: "Ref2VA", referenceOverrides: changed },
        ]);
        const before = structuredClone(draft);
        assert.throws(() => repartitionDirectorClips(draft, { shotIds: shots, segments: [{ shot_ids: shots }] }),
            error => (error as any).diagnostics?.some((entry: any) => entry.code === "CLIP_REFERENCE_POLICY_CONFLICT"));
        assert.deepEqual(draft, before);
    }
});

test("moving a 2-to-2 boundary keeps distinct manual additions on their original side", () => {
    const shots = ["S1", "S2", "S3", "S4", "S5"];
    const left = manualReference("left", "image:left"), right = manualReference("right", "image:right");
    const policy = (ref: typeof left) => ({ mode: "manual", order: [ref.id], disabled: [], additions: [ref] });
    const value = director([
        { id: "L", shot_ids: shots.slice(0, 2), mode: "Ref2VA", referenceOverrides: policy(left) },
        { id: "R", shot_ids: shots.slice(2), mode: "Ref2VA", referenceOverrides: policy(right) },
    ], 5);
    repartitionDirectorClips(value, { shotIds: shots, segments: [{ shot_ids: shots.slice(0, 3) }, { shot_ids: shots.slice(3) }] });
    assert.deepEqual((value.source.segments as any[]).map(group => group.referenceOverrides), [policy(left), policy(right)]);
});

test("split and remerge preserve exterior frame anchors without making extra interior anchors", () => {
    const shotIds = ["S1", "S2", "S3", "S4"], left = shotIds.slice(0, 2), right = shotIds.slice(2);
    const first = { ...manualReference("first", "image:opening", "scene"), usage: "first_frame" };
    const last = { ...manualReference("last", "image:closing", "scene"), usage: "last_frame" };
    const policy = (additions: Array<typeof first>) => ({ mode: "manual", order: additions.map(ref => ref.id), disabled: [], additions });
    const value = director([{ id: "C1", shot_ids: shotIds, mode: "FL2VA", referenceOverrides: policy([first, last]) }]);
    repartitionDirectorClips(value, { shotIds, segments: [{ shot_ids: left }, { shot_ids: right }] });
    assert.deepEqual((value.source.segments as any[]).map(group => group.referenceOverrides), [policy([first]), policy([last])]);
    repartitionDirectorClips(value, { shotIds, segments: [{ shot_ids: shotIds }] });
    assert.deepEqual((value.source.segments as any[])[0].referenceOverrides, policy([first, last]));
    const interior = director([
        { id: "L", shot_ids: left, mode: "FL2VA", referenceOverrides: policy([first, last]) },
        { id: "R", shot_ids: right, mode: "FL2VA" },
    ]);
    assert.throws(() => repartitionDirectorClips(interior, { shotIds, segments: [{ shot_ids: shotIds }] }),
        error => (error as any).diagnostics?.some((entry: any) => entry.code === "CLIP_REFERENCE_POLICY_CONFLICT" && /段内/.test(entry.message)));
});

test("an inherited look policy stays only with Shots depicting that subject, and caller payload cannot replace it", () => {
    const shotIds = ["S1", "S2", "S3", "S4"], left = shotIds.slice(0, 2), right = shotIds.slice(2);
    const look = { subjectId: "actor", fromStorageKey: "image:old", toStorageKey: "image:new" };
    const style = manualReference("original", "image:style");
    const value = director([{ id: "C1", shot_ids: shotIds, mode: "Ref2VA",
        referenceOverrides: { mode: "manual", order: [style.id], disabled: [], additions: [style], lookOverrides: [look] } }]);
    value.source.character_registry = [{ id: "actor" }];
    value.source.subject_registry = [{ id: "actor", kind: "character",
        entityRef: { ownerKind: "canvas", ownerId: "project", kind: "character", id: "actor" }, pictureBindings: [] }];
    (value.source.shots as any[])[0].subject_usages = [{ subjectId: "actor", presentation: "visible" }];
    repartitionDirectorClips(value, { shotIds, segments: [
        { shot_ids: left, referenceOverrides: { mode: "auto", additions: [] } }, { shot_ids: right },
    ] });
    const [a, b] = value.source.segments as any[];
    assert.deepEqual(a.referenceOverrides.additions, [style]);
    assert.deepEqual(a.referenceOverrides.lookOverrides, [look]);
    assert.deepEqual(b.referenceOverrides.additions, [style]);
    assert.equal(b.referenceOverrides.lookOverrides, undefined);
});


test("v2 partial Shot binding and clearing do not invent legacy input rows for unedited Shots", () => {
    const value = director([
        { id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA" },
        { id: "C2", shot_ids: ["S3", "S4"], mode: "Ref2VA" },
    ]);
    const original = structuredClone(value.source.shots);
    const assetId = "storyboard:manual-slot";
    replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true,
        shots: [{ id: "S2", keyframes: [{ id: "KF:S2:storyboard", assetId, anchor: "opening",
            selection: { mode: "selected_result", resultId: "image:manual" }, subjectIds: [], retain: [], exclude: [], requiredForSubmission: true }] }],
        shotInputs: { S2: { keyframePolicy: "reuse", keyframeAssetId: assetId, assetIds: [assetId] } },
        keyframeBindings: [{ shotId: "S2", bindingId: "manual-slot", assetId, storageKey: "image:manual" }],
    });
    assert.deepEqual(Object.keys(value.shotInputs), ["S2"]);
    assert.equal(value.assets[assetId].storageKey, "image:manual");
    assert.equal(value.assets[assetId].manualStoryboardSelection, true);
    assert.deepEqual((value.source.shots as any[]).filter(s => s.id !== "S2"), (original as any[]).filter(s => s.id !== "S2"));
    replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, shots: [{ id: "S2", keyframes: [] }],
        shotInputs: { S2: { keyframePolicy: "none", assetIds: [] } } });
    assert.deepEqual(value.source.shots, original);
    assert.equal(value.assets[assetId], undefined);
    assert.deepEqual(Object.keys(value.shotInputs), ["S2"]);
});

test("an unchanged generated frame is not made manual by timing edits; explicitly rebinding the same bytes is manual", () => {
    const value = director([{ id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA" }], 2);
    const frame = { id: "auto-frame", assetId: "AUTO", anchor: "opening", selection: { mode: "latest_success" },
        subjectIds: [], retain: [], exclude: [], requiredForSubmission: true };
    (value.source.shots as any[])[0].keyframes = [frame];
    value.assets.AUTO = { version: "generated", status: "generated", storageKey: "image:auto" };
    const existing = { shotId: "S1", bindingId: "old-slot", assetId: "AUTO", storageKey: "image:auto" };
    replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, shots: [{ id: "S1", visual: "revised" }], keyframeBindings: [existing] });
    assert.notEqual(value.assets.AUTO.manualStoryboardSelection, true);
    const manual = "storyboard:manual";
    replaceDirectorClipStoryboard(value, { segmentId: "C1", patch: true, shots: [{ id: "S1", keyframes: [{ ...frame, assetId: manual }] }],
        keyframeBindings: [{ ...existing, assetId: manual, bindingId: "manual" }] });
    assert.equal(value.assets[manual].manualStoryboardSelection, true);
});

test("explicit cast edit supersedes the unresolved Hermes cast trace, unrelated edits retain it",()=>{
    const value=director([{id:"C1",shot_ids:["S1","S2"],mode:"Ref2VA"}],2);
    const source=value.source as Record<string,any>;
    Object.assign(source.shots[0],{hermesReferenceTraceMode:"unresolved",hermesCharacterNames:["迟登记角色"],hermesPropNames:["书"]});
    replaceDirectorClipStoryboard(value,{segmentId:"C1",patch:true,shots:[{id:"S1",visual:"新构图"}]});
    assert.deepEqual((value.source as any).shots[0].hermesCharacterNames,["迟登记角色"]);
    replaceDirectorClipStoryboard(value,{segmentId:"C1",patch:true,shots:[{id:"S1",characters:[]}]});
    assert.equal((value.source as any).shots[0].hermesCharacterNames,undefined);
    assert.deepEqual((value.source as any).shots[0].hermesPropNames,["书"]);
    replaceDirectorClipStoryboard(value,{segmentId:"C1",patch:true,shots:[{id:"S1"}],shotInputs:{S1:{assetIds:["other"],keyframePolicy:"none"}}});
    assert.equal((value.source as any).shots[0].hermesPropNames,undefined);
});

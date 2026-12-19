import assert from "node:assert/strict";
import test from "node:test";
import { directorModules, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { replaceDirectorClipStoryboard, repartitionDirectorClips } from "./clip-storyboard.js";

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

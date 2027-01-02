import assert from "node:assert/strict";
import test from "node:test";
import { applyStoryboardTracks, deriveStoryboardTrack, derivedStoryboardTracks, splitStoryboardTracks } from "./storyboard-track.js";

const production = (keyframes: Record<string, unknown[]>, assets: Record<string, unknown>) => ({
    director: {
        assets, shotInputs: {},
        source: {
            version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, fps_num: 24, fps_den: 1,
            shots: [{ id: "S1", duration_frames: 48, keyframes: keyframes.S1 || [] },
                { id: "S2", duration_frames: 24, keyframes: keyframes.S2 || [] }],
            segments: [{ id: "CLIP", shot_ids: ["S1", "S2"] }],
        },
    },
    clipGroups: [{ id: "CLIP", shotIds: ["S1", "S2"], nodeId: "H3", segmentId: "clip-1" }],
}) as any;

test("generation preflight projects schedule issues from the exact formal source without adding them to canvas data", () => {
    const data = production({}, {});
    const formal = { id: "bound", productionClipProjection: { targetId: "CLIP" }, prompt: "[Shot 1] Hold.\n[Shot 2] At 1s, the shot hard-cuts." };
    const project = { nodes: [{ metadata: { segments: [formal] } }] };
    const tracks = derivedStoryboardTracks(data, [formal]);
    assert.equal(tracks.bound.promptScheduleIssue?.code, "CLIP_SHOT_SCHEDULE_MISMATCH");
    applyStoryboardTracks(project, tracks);
    assert.ok(!Object.hasOwn(formal, "promptScheduleIssue"));
    assert.ok(!derivedStoryboardTracks(data, [{ ...formal, prompt: formal.prompt.replace("At 1s", "At 2s") }]).bound.promptScheduleIssue);
});

const opening = (assetId: string, nodeId: string) =>
    ({ id: `KF:${nodeId}`, assetId, anchor: "opening", requiredForSubmission: true, sourceNode: { nodeId } });

test("the storyboard track is derived from the authored Shot keyframes, not from the canvas copy", () => {
    const data = production({ S1: [opening("FRAME", "NEW-NODE")] }, { FRAME: { storageKey: "image:new", nodeId: "NEW-NODE" } });
    // 画布上还停在旧图、甚至引用了不存在的 binding：读取时必须被 owner 覆盖。
    const stale = { id: "clip-1", productionClipProjection: { targetId: "CLIP" }, storyboardModeEnabled: true,
        storyboardShots: [{ id: "S1", duration: 2, referenceBindingId: "old-slot" }, { id: "S2", duration: 1 }],
        referenceBindings: [{ id: "old-slot", role: "storyboard", mediaType: "image", storageKey: "image:old", sourceNodeId: "OLD-NODE" },
            { id: "scene", role: "scene", mediaType: "image", storageKey: "image:scene" }] };
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, stale)!;
    assert.deepEqual(track.storyboardShots, [{ id: "S1", duration: 2, referenceBindingId: "old-slot" }, { id: "S2", duration: 1 }]);
    assert.equal(track.duration, 3);
    const slot = track.referenceBindings.find(binding => binding.id === "old-slot")!;
    assert.equal(slot.storageKey, "image:new");
    assert.equal(slot.sourceNodeId, "NEW-NODE");
    assert.equal(slot.role, "storyboard");
    assert.deepEqual(track.referenceBindings.find(binding => binding.id === "scene")?.storageKey, "image:scene",
        "non-storyboard references survive the derivation");
    assert.equal(track.referenceBindings.filter(binding => binding.role === "storyboard").length, 1,
        "the replaced slot must not leave the old storyboard image behind");
});

test("a brand-new keyframe reaches the slot without ever being registered in the canvas catalog", () => {
    const data = production({ S1: [opening("FRAME-NEW", "NODE-A")] }, { "FRAME-NEW": { storageKey: "image:fresh", nodeId: "NODE-A" } });
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, { storyboardShots: [{ id: "S1", duration: 2 }, { id: "S2", duration: 1 }] })!;
    assert.equal(track.storyboardShots[0].referenceBindingId, "storyboard:FRAME-NEW");
    assert.equal(track.referenceBindings[0].storageKey, "image:fresh");
});

test("clearing the Shot keyframe empties the slot and drops its storyboard reference", () => {
    const data = production({}, {});
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] },
        { storyboardShots: [{ id: "S1", duration: 2, referenceBindingId: "slot" }, { id: "S2", duration: 1 }],
            referenceBindings: [{ id: "slot", role: "storyboard", mediaType: "image", storageKey: "image:old" }] })!;
    assert.equal(track.storyboardShots[0].referenceBindingId, undefined);
    assert.deepEqual(track.referenceBindings, []);
});

test("a shot's exact archived binding is projected only once even if it was not in a saved slot", () => {
    const data = production({ S1: [opening("FRAME", "N")] }, {
        FRAME: { storageKey: "image:shot", canvasReferenceBindingId: "known-frame" },
    });
    const existing = { storyboardShots: [], referenceBindings: [
        { id: "known-frame", role: "keyframe", mediaType: "image", storageKey: "image:shot" },
    ] };
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, existing)!;
    assert.equal(track.storyboardShots[0].referenceBindingId, "known-frame");
    assert.deepEqual(track.referenceBindings.map(ref => [ref.id, ref.role]), [["known-frame", "storyboard"]]);
    assert.equal(existing.referenceBindings[0].role, "keyframe");
});

test("explicit text-only settings keep Shot timings and standalone Clip anchors on read", () => {
    const data = production({ S1: [opening("FRAME", "N")] }, { FRAME: { storageKey: "image:shot" } });
    data.settings = { storyboardImageMode: "skip" };
    const clipAnchor = { id: "clip-first", role: "keyframe", usage: "first_frame", mediaType: "image", storageKey: "image:anchor" };
    const existing = {
        storyboardShots: [{ id: "S1", duration: 2, referenceBindingId: "shot-only" }],
        referenceBindings: [clipAnchor, { id: "shot-only", role: "storyboard", mediaType: "image", storageKey: "image:shot" }],
    };
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, existing)!;
    assert.deepEqual(track.storyboardShots, [{ id: "S1", duration: 2 }, { id: "S2", duration: 1 }]);
    assert.deepEqual(track.referenceBindings, [clipAnchor]);
    assert.equal(data.director.assets.FRAME.storageKey, "image:shot");
    assert.equal(existing.storyboardShots[0].referenceBindingId, "shot-only");
});

test("legacy shotInputs keyframes stay projectable and manual segments are left alone", () => {
    const data = {
        director: { assets: { OLD: { storageKey: "image:legacy", nodeId: "N" } },
            shotInputs: { S1: { keyframePolicy: "reuse", keyframeAssetId: "OLD" } },
            source: { fps_num: 24, fps_den: 1, shots: [{ id: "S1", start_frame: 0, end_frame: 48 }], segments: [{ id: "CLIP", shot_ids: ["S1"] }] } },
        clipGroups: [{ id: "CLIP", shotIds: ["S1"], nodeId: "H3", segmentId: "clip-1" }],
    } as any;
    const track = deriveStoryboardTrack(data, { shotIds: ["S1"] }, { storyboardShots: [{ id: "S1", duration: 2, referenceBindingId: "slot" }] })!;
    assert.equal(track.storyboardShots[0].duration, 2);
    assert.equal(track.storyboardShots[0].referenceBindingId, "slot");
    assert.equal(track.referenceBindings[0].storageKey, "image:legacy");

    const project = { nodes: [{ id: "H3", metadata: { segments: [
        { id: "clip-1", productionClipProjection: { targetId: "CLIP" }, storyboardShots: [] },
        { id: "manual", storyboardShots: [{ id: "X", duration: 3 }] },
    ] } }] };
    const tracks = derivedStoryboardTracks(data, project.nodes[0].metadata!.segments as any);
    assert.deepEqual(Object.keys(tracks), ["clip-1"]);
    const changed = applyStoryboardTracks(project as any, tracks);
    assert.deepEqual(changed, ["clip-1"]);
    // 画布该段没存过绑定 → 派生用 assetId 生成稳定 id
    assert.equal(project.nodes[0].metadata.segments[0].storyboardShots[0].referenceBindingId, "storyboard:OLD");
    assert.deepEqual(project.nodes[0].metadata.segments[1].storyboardShots, [{ id: "X", duration: 3 }]);
});

test("a Clip whose shots or assets cannot be resolved keeps whatever the canvas already has", () => {
    const data = production({}, {});
    assert.equal(deriveStoryboardTrack(data, { shotIds: ["S1", "MISSING"] }, {}), undefined);
});

test("drafts without clipGroups derive membership from the authored Segment", () => {
    // 生产草稿行不存 clipGroups，稳定的 targetId 仍能找到源稿 shot_ids。
    const data = production({ S1: [opening("FRAME", "N")] }, { FRAME: { storageKey: "image:new", nodeId: "N" } });
    delete (data as any).clipGroups;
    const segments = [{ id: "clip-1", sourceShotId: "S1~S2", productionClipProjection: { targetId: "CLIP" }, storyboardShots: [], referenceBindings: [] }];
    const tracks = derivedStoryboardTracks(data, segments as any);
    assert.deepEqual(Object.keys(tracks), ["clip-1"]);
    assert.equal(tracks["clip-1"].storyboardShots.length, 2);
    assert.equal(tracks["clip-1"].referenceBindings[0].storageKey, "image:new");
    assert.equal(derivedStoryboardTracks(data, [{ id: "manual", storyboardShots: [] }] as any)["manual"], undefined);
});

test("the source membership and Shot frames win over stale aggregate and canvas membership, even when slots already match", () => {
    const data = production({}, {});
    delete data.clipGroups;
    data.director.source.segments = [{ id: "C4", shot_ids: ["S4"] }, { id: "C5", shot_ids: ["S6", "S5"] }];
    data.director.source.shots = [{ id: "S4", duration_frames: 120 }, { id: "S5", duration_frames: 48 }, { id: "S6", duration_frames: 144 }];
    const segments = [
        { id: "4", duration: 9, sourceShotId: "S5", productionClipProjection: { targetId: "C4" }, storyboardShots: [{ id: "S4", duration: 5 }] },
        { id: "5", duration: 4, sourceShotId: "S4", productionClipProjection: { targetId: "C5" }, storyboardShots: [] },
    ].map(row => ({ ...row, storyboardModeEnabled: true, referenceBindings: [] }));
    const project = { nodes: [{ metadata: { segments } }] };
    const tracks = derivedStoryboardTracks(data, segments);
    assert.deepEqual(applyStoryboardTracks(project, tracks), ["4", "5"]);
    assert.deepEqual(segments.map(row => row.duration), [5, 8]);
    assert.deepEqual(segments[1].storyboardShots, [{ id: "S6", duration: 6 }, { id: "S5", duration: 2 }]);
    assert.deepEqual(applyStoryboardTracks(project, tracks), []);
    data.director.source.fps_num = 30000; data.director.source.fps_den = 1001;
    assert.equal(derivedStoryboardTracks(data, segments)["5"].duration, 192 * 1001 / 30000);
});

test("legacy canvas segment (no productionClipProjection) also keeps its own duration", () => {
    const data = production({ S1: [opening("FRAME", "N")] }, { FRAME: { storageKey: "image:new", nodeId: "N" } });
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, {})!;
    // 老画布：没有 productionClipProjection，靠 sourceShotId 以外的自身字段同步。
    const segment = { id: "legacy-1", duration: 7.5, storyboardModeEnabled: true, storyboardShots: [], referenceBindings: [] };
    const project = { nodes: [{ id: "H3", metadata: { segments: [segment] } }] };
    applyStoryboardTracks(project as any, { "legacy-1": track });
    assert.equal(segment.duration, 7.5, "老画布段自身时长同样应保留");
});

test("segment with missing duration falls back to track duration", () => {    const data = production({ S1: [opening("FRAME", "N")] }, { FRAME: { storageKey: "image:new", nodeId: "N" } });
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] }, {})!;
    const segment = { id: "clip-1", duration: 0, storyboardShots: [], referenceBindings: [] } as any;
    const project = { nodes: [{ id: "H3", metadata: { segments: [segment] } }] };
    applyStoryboardTracks(project as any, { "clip-1": track });
    assert.equal(segment.duration, 3, "段自身无有效时长时用 track 兜底");
});

test("???????? id????????????????????????", () => {
    const live = { id: "clip-1", storyboardShots: [{ id: "OLD-1", referenceBindingId: "b1" }, { id: "OLD-2", referenceBindingId: "b2" }] } as any;
    const track = { storyboardShots: [{ id: "NEW-1", referenceBindingId: "b1" }, { id: "NEW-2", referenceBindingId: "b2" }] } as any;
    const { applicable, stale } = splitStoryboardTracks([live], { "clip-1": track });
    assert.deepEqual(stale, [], "???????<Picture N> ????????????");
    assert.equal(applicable["clip-1"], track);
});

test("????????????????????????????????", () => {
    const live = { id: "clip-1", storyboardShots: [{ id: "S1", referenceBindingId: "b1" }, { id: "S3", referenceBindingId: "b3" }] } as any;
    const track = { storyboardShots: [{ id: "S1", referenceBindingId: "b1" }, { id: "S2", referenceBindingId: "b2" }, { id: "S3", referenceBindingId: "b3" }] } as any;
    const { applicable, stale } = splitStoryboardTracks([live], { "clip-1": track });
    assert.deepEqual(stale, ["clip-1"], "??????????????????");
    assert.equal(applicable["clip-1"], undefined);
});

test("skip still projects a manually selected Shot image; an archived automatic frame remains skipped", () => {
    const data = production({ S1: [opening("AUTO", "A")], S2: [opening("MANUAL", "M")] }, {
        AUTO: { storageKey: "image:auto", nodeId: "A", canvasReferenceBindingId: "old-projection-only" },
        MANUAL: { storageKey: "image:manual", nodeId: "M", canvasReferenceBindingId: "manual-slot", manualStoryboardSelection: true },
    });
    data.settings = { storyboardImageMode: "skip" };
    const track = deriveStoryboardTrack(data, { shotIds: ["S1", "S2"] })!;
    assert.deepEqual(track.storyboardShots, [{ id: "S1", duration: 2 }, { id: "S2", duration: 1, referenceBindingId: "manual-slot" }]);
    assert.deepEqual(track.referenceBindings.map(ref => [ref.id,ref.storageKey]), [["manual-slot","image:manual"]]);
    assert.equal(data.settings.storyboardImageMode, "skip");
});

test("formal silence inventory prevents extra spoken directions in preflight, without mutating saved prompt", () => {
    const data = production({}, {});
    data.director.source.shots.forEach((shot: any)=>{shot.dialogues=[];});
    const prompt = "subject_definitions:\nS\nsummary:\n[Ref2VA] X\nretention_analysis:\nR\ndetailed_description:\n[Shot 1] Hold. <d>[Chinese] 固定</d>\n[Shot 2] Hold.\noverall_soundscape:\nRain\nnon_diegetic_music:\nN/A";
    const clip = {id:"bound",productionClipProjection:{targetId:"CLIP"},prompt};
    assert.equal(derivedStoryboardTracks(data,[clip]).bound.promptScheduleIssue?.code,"CLIP_DIALOGUE_MISMATCH");
    assert.equal(derivedStoryboardTracks(data,[{...clip,prompt:prompt.replace("<d>[Chinese] 固定</d>","No speech.")}]).bound.promptScheduleIssue,undefined);
    assert.equal(clip.prompt,prompt);
});

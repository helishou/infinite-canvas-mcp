import assert from "node:assert/strict";
import test from "node:test";
import { readProductionContext } from "./production-context.js";

const fixture = () => ({
    episodeId: "ep-1", projectId: "canvas-1",
    production: {
        episodeId: "ep-1", revision: 7, publishedVersion: 2, updatedAt: "now", archivedAt: null,
        draft: { settings: { frame: "wide" }, scenes: [], director: { unresolved: ["check light"], source: {
            script_scenes: [{ id: "ss1", scene_id: "room", blocks: [{ id: "d1", kind: "dialogue", text: "Go", speaker: "Lin" }] }],
            character_registry: [{ id: "c1", name: "Lin" }], scene_registry: [{ id: "room", name: "Room" }], problems: ["continuity"],
            shots: [{ id: "sh1", duration_frames: 96, action: "enter", dialogues: [{ speaker: "Lin", text: "Go" }] }], segments: [
                { id: "formal-b", shot_ids: ["sh1"], prompt: "source prompt" }, { id: "formal-a", shot_ids: ["sh1"] },
            ],
        } } },
    } as any,
    project: { id: "canvas-1", revision: 11, nodes: [{ id: "node-1", type: "minimax-video", metadata: {
        productionOwnerKind: "episode", productionOwnerId: "ep-1", segments: [
            { id: "physical-b", productionClipProjection: { targetId: "formal-b" }, prompt: "canvas prompt", selectedVideoModel: "model-x", h3ParameterOverrides: ["duration"], duration: 4, referenceBindings: [{ id: "ref-1", storageKey: "media/ref.png", rawBlob: "must be omitted" }], resultStorageKey: "media/out.mp4", history: [{ huge: true }] },
            { id: "physical-a", productionClipProjection: { targetId: "formal-a" }, prompt: "second prompt" },
        ],
    } }] } as any,
});

test("production context resolves requested formal IDs in source order and returns compact data", () => {
    const context = readProductionContext({ ...fixture(), clipIds: ["formal-a", "formal-b"] });
    assert.equal(context.productionRevision, 7);
    assert.equal(context.canvasRevision, 11);
    assert.deepEqual(context.clips.map(clip => [clip.clipId, clip.nodeId, clip.segmentId, clip.shotId]), [
        ["formal-b", "node-1", "physical-b", "sh1"], ["formal-a", "node-1", "physical-a", "sh1"],
    ]);
    assert.equal(context.clips[0].prompt, "canvas prompt");
    assert.equal(context.clips[0].selectedVideoModel, "model-x");
    assert.deepEqual(context.clips[0].h3ParameterOverrides, ["duration"]);
    assert.equal("rawBlob" in context.clips[0].references[0], false);
    assert.deepEqual(context.clips[0].selectedResult, { storageKey: "media/out.mp4" });
    assert.equal("history" in context.clips[0], false);
    assert.deepEqual(context.dialogue, [
        { sceneId: "room", id: "d1", kind: "dialogue", text: "Go", speaker: "Lin" },
        { shotId: "sh1", speaker: "Lin", text: "Go" },
    ]);
});

test("omitted selection reads every formal clip and preserves an intentionally empty canvas prompt", () => {
    const data = fixture();
    const node = (data.project!.nodes as any[])[0];
    node.metadata.segments[0].prompt = "";
    const context = readProductionContext(data);
    assert.deepEqual(context.clips.map(clip => clip.clipId), ["formal-b", "formal-a"]);
    assert.equal(context.clips[0].prompt, "");
    assert.equal(context.clips[0].duration, 4);
});

test("unknown formal clip selection is rejected explicitly", () => {
    assert.throws(() => readProductionContext({ ...fixture(), clipIds: ["missing"] }), /Unknown formal clip IDs/);
});

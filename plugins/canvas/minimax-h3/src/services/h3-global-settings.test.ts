import test from "node:test";
import assert from "node:assert/strict";
import type { H3Segment } from "../types";
import { applyH3GlobalSettings, formalContinuationBoundaryUpdates, patchAllH3Clips } from "./h3-global-settings";
import { readDefaultParams, setDefaultParamsCache } from "./h3-defaults";
import { resolveH3Runtime } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";

test("global H3 edits update every Clip and remain available to new Clips", () => {
    const clips: H3Segment[] = [
        { id: "one", prompt: "first", duration: 5, megapixels: 0.4, referenceBindings: [{ id: "ref-one", role: "scene", type: "image", sourceNodeId: "image-one" }] },
        { id: "two", prompt: "second", duration: 8, megapixels: 0.6 },
    ];
    const update = patchAllH3Clips({}, clips, { megapixels: 0.9, duration: 6, styleTemplateId: "modern-korean" });
    assert.deepEqual(update.segments.map((clip) => [clip.start, clip.duration, clip.megapixels]), [[0, 6, 0.9], [6, 6, 0.9]]);
    assert.equal(update.segments[0].prompt, "first");
    assert.equal(update.segments[1].prompt, "second");
    assert.deepEqual(update.segments.map((clip) => clip.styleTemplateId), ["modern-korean", "modern-korean"]);
    assert.deepEqual(update.segments[0].referenceBindings, clips[0].referenceBindings);
    const newClip = applyH3GlobalSettings({ id: "three", prompt: "new", duration: 5, megapixels: 0.2 }, update);
    assert.equal(newClip.duration, 6);
    assert.equal(newClip.megapixels, 0.9);
    assert.equal(newClip.prompt, "new");
    assert.equal(newClip.styleTemplateId, "modern-korean");
});

test("clearing a global setting still clears an inherited value on new Clips", () => {
    const update = patchAllH3Clips({}, [{ id: "one", sampler: "euler" }], { sampler: undefined });
    assert.equal(update.segments[0].sampler, undefined);
    assert.equal(update.h3GlobalSettings.sampler, null);
    assert.equal(applyH3GlobalSettings({ id: "two", sampler: "euler" }, JSON.parse(JSON.stringify(update))).sampler, undefined);
});

test("new Clips keep explicitly chosen global fields while following defaults for other fields", () => {
    const clip = applyH3GlobalSettings({ id: "new", h3ParameterPolicy: "defaults", videoSteps: 99 }, { h3GlobalSettings: { megapixels: 0.9, motionContextEnabled: true } });
    const params = resolveH3Runtime(clip as unknown as Record<string, unknown>, {}, {}, { megapixels: 0.4, videoSteps: 12, tailFrameContinuation: true }).params;
    assert.equal(params.megapixels, 0.9);
    assert.equal(params.steps, 12);
    assert.equal(params.motionContextEnabled, false);
    assert.equal(params.tailFrameContinuation, true);
});

test("new Clips do not inherit bulk continuation decisions; existing explicitly edited Clips keep them", () => {
    const update = patchAllH3Clips({}, [{ id: "A" }], { motionContextEnabled: true });
    assert.equal(update.segments[0].motionContextEnabled, true);
    const fresh = applyH3GlobalSettings({ id: "B" }, update);
    assert.equal(fresh.motionContextEnabled, false);
    assert.equal(fresh.tailFrameContinuation, true);
});

test("global imports cannot restore the conflicting raw patch over atomic continuation edits", () => {
    const result = patchAllH3Clips({}, [{ id: "a" }, { id: "b" }], { tailFrameContinuation: true, motionContextEnabled: true });
    assert.equal(result.h3GlobalSettings.motionContextEnabled, false);
    for (const clip of result.segments) {
        assert.equal(clip.tailFrameContinuation, true);
        assert.equal(clip.motionContextEnabled, false);
    }
});

test("global continuation edits target every formal outgoing boundary and keep the terminal Clip closed", () => {
    const segments: H3Segment[] = [
        { id: "a", tailFrameContinuation: false, motionContextEnabled: false, productionClipProjection: { targetId: "source-a" } },
        { id: "b", tailFrameContinuation: false, motionContextEnabled: true, productionClipProjection: { targetId: "source-b" } },
        { id: "c", tailFrameContinuation: false, motionContextEnabled: false, productionClipProjection: { targetId: "source-c" } },
        { id: "manual", tailFrameContinuation: false, motionContextEnabled: false },
    ];
    const result = formalContinuationBoundaryUpdates(segments, { tailFrameContinuation: true });
    // 三项续接开关互斥：显式编辑任一项时同事务写全另两项的关闭值，避免缺省把它们重新打开。
    assert.deepEqual(result.boundaries, [
        { segmentId: "a", tailFrameContinuation: true, motionContextEnabled: false, videoContinuation: false },
        { segmentId: "b", tailFrameContinuation: true, motionContextEnabled: false, videoContinuation: false },
    ]);
    assert.deepEqual(result.projectedValues, [
        ...result.boundaries,
        { segmentId: "c", tailFrameContinuation: false, motionContextEnabled: false, videoContinuation: false },
    ]);
});

test("global resolution preserves unrelated workflow inputs, legacy keys and inherited values", () => {
    const key = "local::test::flow";
    const clips: H3Segment[] = [
        { id: "a", selectedVideoModel: "local::test", selectedVideoModelEnabled: true, selectedVideoModelFieldValues: { flow: { seed: 17 }, discarded: { seed: 99 } } },
        { id: "b", selectedVideoModel: "local::test", h3ParameterPolicy: "defaults" },
    ];
    const metadata = { h3GlobalSettings: { selectedVideoModelFieldValues: { previous: { mode: "saved" } } } };
    const patch = { selectedVideoModelFieldValues: { [key]: { width: 1620, height: 900 } } };
    const previous = readDefaultParams();
    try {
        setDefaultParamsCache({ selectedVideoModelFieldValues: { [key]: { seed: 88 } } });
        const result = patchAllH3Clips(metadata, clips, patch, true);
        assert.deepEqual(result.segments[0].selectedVideoModelFieldValues, { ...clips[0].selectedVideoModelFieldValues, [key]: { seed: 17, width: 1620, height: 900 } });
        assert.deepEqual(result.segments[1].selectedVideoModelFieldValues, { [key]: { seed: 88, width: 1620, height: 900 } });
        assert.deepEqual(applyH3GlobalSettings({ id: "new" }, result).selectedVideoModelFieldValues,
            { previous: { mode: "saved" }, ...patch.selectedVideoModelFieldValues });
    } finally {
        setDefaultParamsCache(previous);
    }
});

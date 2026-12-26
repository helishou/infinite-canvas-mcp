import assert from "node:assert/strict";
import test from "node:test";
import { h3PreviousClip, indexH3Boundaries } from "./h3-boundary-source.js";
import { resolveClipContinuation } from "./h3-child-submission.js";
import { readSegmentVideoDependencies } from "../drama/pipeline/video-dependencies.js";
import { defaultDirectorBoundary } from "../drama/continuity-defaults.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

const a = { id: "s1", productionClipProjection: { targetId: "a" }, result: "a.mp4", resultStorageKey: "video:a",
    generationLogId: "result-a", tailFrameContinuation: false };
const b = { id: "s1", productionClipProjection: { targetId: "b" } };
const wrong = { id: "wrong", tailFrameContinuation: true, result: "wrong.mp4" };
const node = (id: string, segments: unknown[]) => ({ id, type: "minimax-h3:video", metadata: { segments } });
const canvas = { nodes: [node("different-scene", [wrong, b]), node("previous-scene", [a])] };
const edge = { from: "a", to: "b", tailFrame: true, videoContinuation: false };

test("formal edge uses exact cross-node take even with repeated canvas Clip IDs and reversed node order", () => {
    const h3BoundaryIndex = indexH3Boundaries(canvas, [edge]);
    const frozen = JSON.parse(JSON.stringify({ ...canvas, h3BoundaryIndex }));
    const source = h3PreviousClip(frozen, "different-scene", "s1", wrong);
    assert.equal(source.nodeId, "previous-scene");
    assert.equal(source.previous?.resultStorageKey, "video:a");
    assert.equal(resolveClipContinuation(b, source.previous, false, {}).useTailFrame, true);
    assert.equal(h3PreviousClip(frozen, "previous-scene", "s1").previous, undefined);
    assert.equal(a.tailFrameContinuation, false);
});

test("disabled formal edge ignores stale copied node switches; unowned snapshots retain legacy behavior", () => {
    const h3BoundaryIndex = indexH3Boundaries(canvas, [{ ...edge, tailFrame: false }]);
    assert.equal(h3PreviousClip({ ...canvas, h3BoundaryIndex }, "different-scene", "s1", wrong).previous?.tailFrameContinuation, false);
    assert.equal(h3PreviousClip(canvas, "different-scene", "s1", wrong).previous, wrong);
});

test("missing or duplicate source does not silently consume another Clip", () => {
    for (const project of [{ nodes: [canvas.nodes[0]] }, { nodes: [...canvas.nodes, node("duplicate", [a])] }]) {
        const h3BoundaryIndex = indexH3Boundaries(project, [edge]);
        const { previous, formal } = h3PreviousClip({ ...project, h3BoundaryIndex }, "different-scene", "s1", wrong);
        assert.equal(formal, true);
        assert.equal(previous?.tailFrameContinuation, true);
        assert.equal(previous?.result, undefined);
    }
});

test("automatic scheduler uses the same cross-node source and its exact completion receipt", () => {
    const h3BoundaryIndex = indexH3Boundaries(canvas, [edge]);
    const deps = readSegmentVideoDependencies(canvas.nodes, { kind: "episode", id: "episode" }, {}, () => false,
        (...identity) => { assert.deepEqual(identity, ["previous-scene", "s1", "result-a", "video:a"]); return 17; }, h3BoundaryIndex);
    assert.equal(deps.get("b")?.previousSegmentId, "a");
    assert.equal(deps.get("b")?.previousReady, true);
    assert.equal(deps.get("b")?.previousCompletionTime?.(), 17);
});

test("new narrative cuts default off even when two scenes share one environment", () => {
    const segments = [{ id: "a", shot_ids: ["one"] }, { id: "b", shot_ids: ["two"] }];
    const shots = [{ id: "one", source_scene_id: "S1", scene_id: "room" }, { id: "two", source_scene_id: "S2", scene_id: "room" }];
    const director = { source: { shots, segments }, shotInputs: {} } as unknown as DirectorProduction;
    assert.equal(defaultDirectorBoundary(director, "a", "b").tailFrame, false);
    shots[1].source_scene_id = "S1";
    assert.equal(defaultDirectorBoundary(director, "a", "b").tailFrame, true);
    assert.equal(defaultDirectorBoundary(director, "a", "b", { shotInputs: { two: { keyframeAssetId: "image", keyframePolicy: "opening" } } }).tailFrame, false);
});

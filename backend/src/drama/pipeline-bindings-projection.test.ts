import assert from "node:assert/strict";
import test from "node:test";
import { sourceDirectSegment } from "./clip-inputs.js";

const binding = (id: string) => ({ id, bindingId: id, assetId: `asset-${id}`, label: `<Picture 1>`, role: "character", storageKey: `image:${id}`, mediaType: "image", enabled: true, order: 0 });

function data(workflow: Record<string, unknown> = {}) {
    return {
        director: {
            workflow,
            source: { segments: [{ id: "seg-1", shot_ids: ["shot-1"], mode: "ref2va" }], shots: [{ id: "shot-1", duration_frames: 48 }] },
            assets: {}, shotInputs: {}, boundaries: [],
        },
        clipGroups: [],
    } as any;
}

const project = { nodes: [{ id: "node-1", type: "h3", metadata: { segments: [] } }] };
const group = { id: "seg-1", nodeId: "node-1", segmentId: "seg-1", shotIds: ["shot-1"] } as any;

test("sync-clips 保留 prompts 标记写回的绑定，不让后续投影清空参考图", () => {
    const existing = { prompt: "p", referenceBindings: [binding("a")], pipelineReferenceBindings: true };
    const projected = sourceDirectSegment(project, data(), group, "seg-1", existing, undefined, true);
    assert.equal(projected?.referenceBindings.length, 1);
    assert.equal(projected?.referenceBindings[0].storageKey, "image:a");
});

test("重新分镜回退后不复活旧绑定，即使画布段还带旧标记", () => {
    const existing = { prompt: "p", referenceBindings: [binding("old")], pipelineReferenceBindings: true };
    const rewound = data({ pipelineRewind: { episodeId: "ep", to: "script", generation: "g1" } });
    const projected = sourceDirectSegment(project, rewound, group, "seg-1", existing, undefined, true);
    assert.equal(projected?.referenceBindings.length, 0);
});

test("没有 prompts 标记的老数据保持原投影行为（不会被误保留）", () => {
    const existing = { prompt: "p", referenceBindings: [binding("legacy")] };
    const projected = sourceDirectSegment(project, data(), group, "seg-1", existing, undefined, true);
    assert.equal(projected?.referenceBindings.length, 0);
});

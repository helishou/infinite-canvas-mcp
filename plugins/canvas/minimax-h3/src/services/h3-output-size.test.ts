import assert from "node:assert/strict";
import test from "node:test";
import { H3_EXPLICIT_WORKFLOW_SIZE } from "@basketikun/canvas-agent/drama/video-resolution";
import type { CanvasVideoModelField, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { resolveH3WorkflowSizes, scaleH3ShortEdge } from "./h3-output-size";

const current = { width: 864, height: 480 };
const aspect = "16:9 (Widescreen)";
const field = (id: string, max: number, step: number): CanvasVideoModelField => ({ id, name: id, type: "number", max, step });
function workflow(model: string, max: number, grid: number, width = "width", height = "height"): CanvasVideoModelSchema {
    return { model, kind: "workflow", workflow: "render", supported: true, fields: [field(width, max, grid), field(height, 1088, grid)], presetFieldIds: { width, height } };
}

test("all-Clip presets accept compliant per-workflow pixels, including the 864×480 aligned 16:9 start", () => {
    const a = workflow("local::omni", 1920, 32);
    const b = workflow("remote::precise", 1920, 1, "w", "h");
    const plan = resolveH3WorkflowSizes([a, b], scaleH3ShortEdge(current, 1080), current, aspect, "quality");
    assert.deepEqual(plan, { actual: { width: 1920, height: 1088 }, modelFields: {
        "local::omni::render": { width: 1920, height: 1088, [H3_EXPLICIT_WORKFLOW_SIZE]: true },
        "remote::precise::render": { w: 1920, h: 1080, [H3_EXPLICIT_WORKFLOW_SIZE]: true },
    } });
    for (const [shortEdge, max, actual] of [[720, 1280, [1280, 720]], [900, 1600, [1600, 900]]] as const) {
        const value = resolveH3WorkflowSizes([workflow("local::omni", max, 1)], scaleH3ShortEdge(current, shortEdge), current, aspect, "quality");
        assert.deepEqual(value?.actual, { width: actual[0], height: actual[1] });
    }
});

test("only valid provider bounds are accepted; arbitrary exact edits never snap into range", () => {
    const size = scaleH3ShortEdge(current, 1080);
    const restricted = workflow("local::restrict", 1280, 1);
    const wide = workflow("local::omni", 1920, 1);
    assert.equal(resolveH3WorkflowSizes([wide, restricted], size, current, aspect, "quality"), null);
    assert.equal(resolveH3WorkflowSizes([wide], size, current, aspect, "exact"), null);
    assert.equal(resolveH3WorkflowSizes([wide], size, { width: 2200, height: 900 }, aspect, "quality"), null);
    assert.equal(resolveH3WorkflowSizes([wide], { width: 1512, height: 840 }, current, aspect, "exact")?.actual.width, 1512);
});

test("successive shortcuts do not amplify the starting H3 rounding or change a genuine custom ratio", () => {
    const schema = workflow("local::omni", 1920, 1);
    let size = current;
    for (const [quality, width] of [[720, 1280], [900, 1600], [1080, 1920]]) {
        const plan = resolveH3WorkflowSizes([schema], scaleH3ShortEdge(size, quality), size, aspect, "quality");
        assert.ok(plan);
        assert.deepEqual(plan.actual, { width, height: quality });
        size = plan.actual;
    }
    const custom = { width: 1944, height: 1080 };
    assert.deepEqual(resolveH3WorkflowSizes([schema], scaleH3ShortEdge(custom, 900), custom, aspect, "quality")?.actual, { width: 1620, height: 900 });
});

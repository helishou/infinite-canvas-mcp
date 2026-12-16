import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas.js";
import { orderedGroupLayout, orderedGroupMemberBounds } from "../src/lib/canvas/ordered-group.js";

// Run from web with the workspace TSX launcher, same fixture for both functions.
const group: CanvasNodeData = { id: "group", title: "Benchmark", type: CanvasNodeType.Group, position: { x: -13, y: 25 }, width: 1800, height: 40000, metadata: { orderedGroup: true, orderedGroupColumns: 8 } };
const child: CanvasNodeData = { id: "image", title: "Benchmark image", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 288, height: 164 };
let checksum = 0;
function formerMemberBounds(i: number, slots: number) {
    // Exact previous call pattern: one full layout for position, one for its
    // dimensions, and one for the separately requested member size.
    const cell = orderedGroupLayout(group, slots)[i];
    const size = (candidate: typeof cell) => {
        const scale = Math.min(1, candidate.width / Math.max(child.width, 1), candidate.height / Math.max(child.height, 1));
        return { width: child.width * scale, height: child.height * scale };
    };
    const centered = size(orderedGroupLayout(group, slots)[i]);
    const bounds = size(orderedGroupLayout(group, slots)[i]);
    return {
        position: { x: group.position.x + cell.x + (cell.width - centered.width) / 2, y: group.position.y + cell.y + (cell.height - centered.height) / 2 },
        ...bounds,
    };
}
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
for (const slots of [8, 64, 512, 2048]) {
    const optimized = (i: number) => orderedGroupMemberBounds(group, i, child, slots);
    const baseline = (i: number) => formerMemberBounds(i, slots);
    for (let i = 0; i < slots; i++) assert.deepEqual(optimized(i), baseline(i));
    const runs = (read: typeof optimized) => {
        const started = performance.now();
        for (let repeat = 0; repeat < 2; repeat++) for (let i = 0; i < slots; i++) {
            const b = read(i);
            checksum += b.height + b.position.x;
        }
        return performance.now() - started;
    };
    runs(optimized);
    runs(baseline);
    const previous: number[] = [], current: number[] = [];
    for (let i = 0; i < 5; i++) {
        if (i % 2 === 0) { previous.push(runs(baseline)); current.push(runs(optimized)); }
        else { current.push(runs(optimized)); previous.push(runs(baseline)); }
    }
    console.log(JSON.stringify({ slots, membersMeasured: slots * 2, baselineMs: median(previous), optimizedMs: median(current), ratio: median(previous) / median(current) }));
}
assert.ok(checksum > 0);

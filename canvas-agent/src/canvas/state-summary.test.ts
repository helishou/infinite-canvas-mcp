import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeCanvasState } from "./state-summary.js";

const project = {
    id: "p1", revision: 3,
    nodes: [{ id: "h3", type: "minimax-h3", title: "clip node", position: { x: 0, y: 0 },
        metadata: { status: "ready", styleTemplates: [{ id: "a" }, { id: "b" }],
            segments: [{ id: "SEG-1", prompt: "正文", results: [{ r: 1 }, { r: 2 }], result: { ok: true } }] } }],
    connections: [{ fromNodeId: "h3", toNodeId: "h3" }],
};

test("canvas_get_state nodeIds 默认读取裁剪重历史字段并给出 hint", () => {
    const out = summarizeCanvasState(project, { nodeIds: ["h3"] }) as any;
    assert.equal(out.metadataTrimmed, true);
    assert.ok(out.hint !== undefined);
    const md = out.nodes[0].metadata;
    assert.equal(md.styleTemplates, undefined);
    assert.equal(md.styleTemplatesCount, 2);
    assert.equal(md.segments[0].results, undefined);
    assert.equal(md.segments[0].resultsCount, 2);
    assert.equal(md.segments[0].prompt, "正文");
    assert.equal(md.segments[0].result.ok, true);
});

test("projection=full 保留原始 metadata；projection=trim 与默认裁剪一致", () => {
    const full = summarizeCanvasState(project, { nodeIds: ["h3"], projection: "full", includeConnections: false }) as any;
    assert.ok(Array.isArray(full.nodes[0].metadata.styleTemplates));
    assert.ok(Array.isArray(full.nodes[0].metadata.segments[0].results));
    assert.equal(full.metadataTrimmed, undefined);
    const trim = summarizeCanvasState(project, { nodeIds: ["h3"], projection: "trim", includeConnections: false }) as any;
    assert.equal(trim.nodes[0].metadata.styleTemplatesCount, 2);
    assert.equal(trim.nodes[0].metadata.segments[0].resultsCount, 2);
});

test("无重历史字段的节点默认读取不标记 metadataTrimmed", () => {
    const light = { id: "p2", revision: 1, nodes: [{ id: "n1", type: "image", title: "t", metadata: { storageKey: "k" } }], connections: [] };
    const out = summarizeCanvasState(light, { nodeIds: ["n1"] }) as any;
    assert.equal(out.metadataTrimmed, undefined);
    assert.equal(out.nodes[0].metadata.storageKey, "k");
});

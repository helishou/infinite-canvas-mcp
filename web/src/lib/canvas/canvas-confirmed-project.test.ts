import test from "node:test";
import assert from "node:assert/strict";
import { confirmedCanvasProjectDetail } from "./canvas-confirmed-project.js";

test("confirmed project notifications keep the complete authoritative snapshot and revision", () => {
    const project = { id: "canvas-id", revision: 41, nodes: [{ id: "image", storageKey: "image:actual" }], connections: [] };
    assert.deepEqual(confirmedCanvasProjectDetail(project), {
        type: "canvas.updated", entityId: "canvas-id", revision: 41, payload: project,
    });
    assert.equal(confirmedCanvasProjectDetail({ ...project, summary: { nodeCount: 1 } }), undefined);
    assert.equal(confirmedCanvasProjectDetail({ ...project, revision: undefined }), undefined);
    assert.equal(confirmedCanvasProjectDetail({ ...project, revision: -1 }), undefined);
});

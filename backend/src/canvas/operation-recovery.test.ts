import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { reconstructCanvasHistory } from "./history-maintenance.js";
import type { CanvasOperation } from "./project-ops.js";

function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    return db;
}

test("stale multi-delete protects only re-created nodes, including edges and replay", t => {
    const db = fixture(t);
    const ids = ["a", "b", "c", "d", "e"];
    for (let mask = 0; mask < 1 << ids.length; mask++) {
        const project = "mask-" + mask;
        const keep = ids.filter((_, i) => mask & (1 << i));
        const remove = ids.filter(id => !keep.includes(id));
        const seed = [...ids, "other"].map(id => ({ id, type: "text", metadata: {} }));
        db.createCanvasProject({ id: project, nodes: seed, connections: [] });
        const change: CanvasOperation[] = [{ type: "update_project", patch: { title: "changed" } }];
        for (const id of keep) change.push(
            { type: "delete_node", id }, { type: "add_node", id, nodeType: "text", title: "new " + id },
            { type: "connect_nodes", id: "edge-" + id, fromNodeId: "other", toNodeId: id });
        db.applyCanvasProjectOperations(project, 0, change);
        const original = [{ type: "delete_node", ids: [...ids] }];
        const stale = () => db.applyCanvasProjectOperations(project, 0, original, { operationId: "op-" + mask, baseRevision: 0 });
        const result = stale();
        assert.deepEqual((result.project.nodes as any[]).map(n => n.id).sort(), [...keep, "other"], project);
        assert.deepEqual((result.project.connections as any[]).map(c => c.toNodeId), keep);
        assert.deepEqual(result.operations, remove.length ? [{ type: "delete_node", ids: remove }] : []);
        assert.deepEqual(original[0].ids, ids);
        assert.deepEqual(stale(), { ...result, duplicated: true });
        assert.deepEqual(db.readCanvasChanges(project, 1).commits[0].operations, result.operations);
    }
});

test("a stale Clip deletion cannot remove a re-created segment or a replacement node's Clip", t => {
    const db = fixture(t);
    const segment = { id: "s", title: "original", taskMode: "t2v", referenceBindings: [] };
    const replacement = { ...segment, title: "replacement" };
    const del = { type: "delete_h3_segment", nodeId: "h", segmentId: "s" };
    const keep = { ...segment, id: "keep" };
    const replace = (segments: unknown[]) => ({ type: "replace_h3_segments", nodeId: "h", segments });
    const scenarios: CanvasOperation[][] = [
        [replace([keep]), replace([keep, replacement])],
        [replace([keep]), { type: "add_h3_segment", nodeId: "h", segment: replacement }],
        [del, replace([keep, replacement])],
        [{ type: "delete_node", id: "h" }, { type: "add_node", id: "h", nodeType: "minimax-h3:video", metadata: { segments: [replacement, keep] } }],
        [replace([keep, segment])], // reordering alone must not protect the target
    ];
    for (const [i, changes] of scenarios.entries()) {
        const id = "clip-case-" + i;
        db.createCanvasProject({ id, nodes: [{ id: "h", type: "minimax-h3:video", metadata: { segments: [segment, keep] } }], connections: [] });
        db.applyCanvasProjectOperations(id, 0, changes);
        const result = db.applyCanvasProjectOperations(id, 0, [del], { baseRevision: 0 });
        const titles = (result.project.nodes as any[])[0].metadata.segments.map((s: any) => s.title);
        assert.equal(titles.includes("replacement"), i !== scenarios.length - 1, id);
        assert.equal(titles.length, i === scenarios.length - 1 ? 1 : 2, id);
        assert.deepEqual(reconstructCanvasHistory(db.db, id, result.revision), result.project);
    }
});

test("live patches skip historic payloads; retries do not load the current graph and still check the journal", t => {
    const db = fixture(t);
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "text", metadata: {} }], connections: [] });
    db.applyCanvasProjectOperations("p", 0, [{ type: "update_project", patch: { title: "Draft".repeat(5000) } }]);
    const prepare = db.db.prepare;
    const reads: string[] = [];
    t.mock.method(db.db, "prepare", function(this: typeof db.db, sql: string) {
        reads.push(sql);
        return prepare.call(this, sql);
    });
    const move = [{ type: "update_node", id: "n", patch: { position: { x: 22, y: 33 } } }];
    const retry = () => db.applyCanvasProjectOperations("p", 0, move, { baseRevision: 0, operationId: "move" }, "delta");
    const first = retry();
    assert.ok(!reads.some(sql => /FROM canvas_operation_batches WHERE project_id.*revision >/i.test(sql)));
    db.applyCanvasProjectOperations("p", 2, [{ type: "update_node", id: "n", patch: { title: "later" } }]);
    reads.length = 0;
    assert.deepEqual(retry(), { ...first, duplicated: true });
    assert.ok(!reads.some(sql => /FROM canvas_(nodes|connections)\b/i.test(sql)));
    assert.throws(() => db.applyCanvasProjectOperations("p", 0, move, { baseRevision: -1 }), /非负整数/);
    db.db.prepare("DELETE FROM canvas_operation_batches WHERE project_id='p' AND revision=1").run();
    assert.throws(retry, { code: "RECEIPT_UNAVAILABLE" });
    assert.throws(() => db.applyCanvasProjectOperations("p", 0, [{ type: "delete_node", id: "n" }], { baseRevision: 0 }), { code: "BASE_HISTORY_UNAVAILABLE" });
    assert.equal(db.getCanvasProjectRevision("p"), 3);
});

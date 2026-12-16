import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { encodeStoredJson } from "../json-storage.js";
import { reconstructCanvasHistory } from "./history-maintenance.js";
import { applyCanvasProjectOperations, type CanvasOperation } from "./project-ops.js";

type Snapshot = { nodes: Array<Record<string, unknown>>; connections: Array<Record<string, unknown>>; selectedNodeIds?: string[] };

function random(seed: number) {
    return (limit: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed * limit / 0x1_0000_0000);
    };
}

test("selection preserves order, repeats, first missing IDs and previous state like the scan predicate", () => {
    const pick = random(1234);
    const nodes = Array.from({ length: 80 }, (_, id) => ({ id: id % 2 ? id : String(id) }));
    const selections: Array<Array<string | number>> = [
        [], nodes.map(node => node.id), nodes.filter((_, i) => i % 3 === 0).map(node => node.id),
        nodes.map(node => node.id).reverse(), Array(64).fill(3), [...nodes.map(node => node.id), "x", "y", "x"],
    ];
    for (let i = 0; i < 120; i++) selections.push(Array.from({ length: pick(128) }, () => pick(i % 2 ? 80 : 85)));
    for (const ids of selections) {
        const snapshot: Snapshot = { nodes, connections: [], selectedNodeIds: ["unchanged"] };
        const missing = ids.map(String).filter(id => !nodes.some(node => String(node.id) === id));
        const apply = () => applyCanvasProjectOperations(snapshot, [{ type: "select_nodes", ids }]);
        if (missing.length) {
            assert.throws(apply, { message: "找不到节点：" + missing.join(",") });
            assert.deepEqual(snapshot.selectedNodeIds, ["unchanged"]);
        } else {
            assert.deepEqual(apply(), [{ type: "select_nodes", ok: true }]);
            assert.deepEqual(snapshot.selectedNodeIds, ids.map(String));
        }
    }
});

// A single command uses linear lookup. Compare a whole batch with those same
// commands one at a time, including generated receipts and operation mutations.
function compareBatch(initial: Snapshot, ops: CanvasOperation[], committedReplay: boolean) {
    const expected = structuredClone(initial), actual = structuredClone(initial);
    const singles = structuredClone(ops), batch = structuredClone(ops);
    const receipts = singles.flatMap(op => applyCanvasProjectOperations(expected, [op], { committedReplay }));
    const results = applyCanvasProjectOperations(actual, batch, { committedReplay });
    assert.deepEqual(results, receipts);
    assert.deepEqual(actual, expected);
    assert.deepEqual(batch, singles);
    return actual;
}

test("mixed batches match individual edits through inserts, duplicate connections, deletions and re-created IDs", () => {
    for (let seed = 0; seed < 40; seed++) {
        const pick = random(0x51c0ffee + seed);
        const ids = Array.from({ length: 24 }, (_, i) => `n${i}`);
        const initial = { nodes: ids.map(id => ({ id, type: "text", metadata: {} })), connections: [] };
        const ops: CanvasOperation[] = [];
        for (let i = 0; i < 100; i++) {
            const fromNodeId = ids[pick(ids.length)], toNodeId = ids[pick(ids.length)];
            const role = ["", "reference", "prompt", "reference|test", "a\0b"][pick(5)];
            const edge = { type: "connect_nodes", id: `e${i}`, fromNodeId, toNodeId, role, order: i };
            ops.push(edge);
            if (i % 5 === 0) ops.push({ ...edge, id: `same-${i}`, order: -1 });
            if (i % 9 === 0) ops.push({ type: "update_node", id: fromNodeId, patch: { title: "edit-" + i } });
            if (i % 23 === 22) {
                ops.push({ type: "delete_node", id: fromNodeId },
                    { type: "add_node", id: fromNodeId, nodeType: "text", position: { x: 2, y: 3 }, index: pick(ids.length) },
                    { ...edge, id: `new-${i}` });
            }
            if (i % 17 === 16) ops.push({ type: "delete_connections", ids: [edge.id], all: i === 50 }, { ...edge, id: `restore-${i}` });
        }
        ops.push({ type: "select_nodes", ids: ids.slice().reverse() });
        compareBatch(initial, ops, seed % 2 === 0);
    }
});

test("legacy duplicate node IDs keep first-match semantics; edge identities cannot collide on a delimiter", () => {
    const initial = {
        nodes: ["dup", "dup", "a", "a\0b", "b\0c", "c"].map(id => ({ id, type: "text" })),
        connections: [],
    };
    const ops: CanvasOperation[] = Array.from({ length: 12 }, (_, i) => ({
        type: "connect_nodes", id: "old-" + i, fromNodeId: "dup", toNodeId: "a", role: "r" + i,
    }));
    ops.push(
        { type: "connect_nodes", id: "one", fromNodeId: "a\0b", toNodeId: "c" },
        { type: "connect_nodes", id: "two", fromNodeId: "a", toNodeId: "b\0c" },
        { type: "update_node", id: "dup", patch: { id: "renamed" } },
        { type: "update_node", id: "dup", patch: { title: "second" } },
    );
    const actual = compareBatch(initial, ops, true);
    assert.equal(actual.nodes[0].id, "renamed");
    assert.equal(actual.nodes[1].title, "second");
    assert.equal(actual.connections.length, 14);
});

test("each compressed history replay owns its graph and strips local H3 fields from seed and edits", t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE canvas_collaboration_checkpoints(project_id TEXT, revision INTEGER, data_json TEXT);" +
        "CREATE TABLE canvas_operation_batches(project_id TEXT, base_revision INTEGER, revision INTEGER, operations_json BLOB, created_at TEXT);");
    const checkpoint = { id: "p", revision: 1, nodes: [{ id: "h", type: "minimax-h3", metadata: { playhead: 1, prompt: "seed" } }], connections: [] };
    const edits = [
        { type: "update_node", id: "h", metadata: { selectedSegmentId: "local", prompt: "saved" } },
        ...Array.from({ length: 50 }, (_, i) => ({ type: "add_node", id: `n${i}`, nodeType: "text", position: { x: i, y: 0 } })),
    ];
    db.prepare("INSERT INTO canvas_collaboration_checkpoints VALUES ('p',1,?)").run(JSON.stringify(checkpoint));
    db.prepare("INSERT INTO canvas_operation_batches VALUES ('p',1,2,?,'now')").run(encodeStoredJson(edits));
    const replay = () => reconstructCanvasHistory(db, "p", 2) as Snapshot;
    const first = replay();
    assert.deepEqual(first.nodes[0].metadata, { prompt: "saved" });
    (first.nodes[0].metadata as Record<string, unknown>).prompt = "local mutation";
    first.nodes.splice(1);
    const second = replay();
    assert.deepEqual(second.nodes[0].metadata, { prompt: "saved" });
    assert.equal(second.nodes.length, 51);
});

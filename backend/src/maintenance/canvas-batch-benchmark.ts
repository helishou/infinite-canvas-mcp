/**
 * Run from backend: node --import tsx src/maintenance/canvas-batch-benchmark.ts
 * Use the identical script at both revisions. No server, providers or user data.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { reconstructCanvasHistory } from "../canvas/history-maintenance.js";
import { applyCanvasProjectOperations, type CanvasOperation } from "../canvas/project-ops.js";
import { encodeStoredJson } from "../json-storage.js";

const warmups = 2;
const samples = 9;

// Keep input creation and verification outside the measured interval. Every
// invocation starts with a fresh graph; index construction is part of the cost.
function measure(size: number, scenario: string, setup: () => () => unknown) {
    const times: number[] = [];
    let sha256 = "";
    for (let i = -warmups; i < samples; i++) {
        const run = setup();
        const start = performance.now();
        const value = run();
        const elapsed = performance.now() - start;
        const digest = createHash("sha256").update(JSON.stringify(value)).digest("hex");
        if (sha256 && digest !== sha256) throw new Error("Non-deterministic result");
        sha256 = digest;
        if (i >= 0) times.push(elapsed);
    }
    times.sort((a, b) => a - b);
    console.log(JSON.stringify({
        scenario, size, warmups, samples, node: process.version,
        medianMs: times[Math.floor(samples / 2)], minMs: times[0], maxMs: times.at(-1), sha256,
    }));
}

for (const size of [200, 1000, 5000]) {
    const ids = Array.from({ length: size }, (_, i) => `node-${i}`);
    const nodes = ids.map((id, i) => ({
        id, type: i % 2 ? "config" : "image", title: `Node ${i}`, metadata: {},
        position: { x: (i % 20) * 320, y: Math.floor(i / 20) * 240 },
    }));
    const selection = { type: "select_nodes", ids };
    const selections = {
        "select-all": ids,
        "select-every-third": ids.filter((_, i) => i % 3 === 0),
        "select-permuted-half": Array.from({ length: size / 2 }, (_, i) => ids[(i * 137) % size]),
    };
    for (const [scenario, selected] of Object.entries(selections)) {
        measure(size, scenario + "/reducer", () => {
            const project = { nodes: structuredClone(nodes), connections: [] };
            const operations = [{ type: "select_nodes", ids: [...selected] }];
            return () => ({ results: applyCanvasProjectOperations(project, operations), project, operations });
        });
    }

    // Recover an imported graph from one committed batch, including SQLite
    // queries, Brotli decode, validation of the revision chain and view stripping.
    const batch: CanvasOperation[] = nodes.map(({ id, type, ...node }) => ({ type: "add_node", id, nodeType: type, ...node }));
    for (let i = 1; i < size; i++) {
        batch.push({ type: "connect_nodes", id: `edge-${i}`, fromNodeId: ids[i - 1], toNodeId: ids[i], role: i % 2 ? "reference" : "result" });
    }
    batch.push(selection);
    const db = new DatabaseSync(":memory:");
    try {
        db.exec("CREATE TABLE canvas_collaboration_checkpoints(project_id TEXT PRIMARY KEY, revision INTEGER, data_json TEXT);" +
            "CREATE TABLE canvas_operation_batches(project_id TEXT, base_revision INTEGER, revision INTEGER, operations_json BLOB, created_at TEXT);");
        db.prepare("INSERT INTO canvas_collaboration_checkpoints VALUES ('p',1,?)").run(JSON.stringify({ id: "p", revision: 1, nodes: [], connections: [] }));
        db.prepare("INSERT INTO canvas_operation_batches VALUES ('p',1,2,?,'2026-01-01T00:00:00Z')").run(encodeStoredJson(batch));
        measure(size, "import-history/sqlite", () => () => reconstructCanvasHistory(db, "p", 2));
    } finally {
        db.close();
    }
}

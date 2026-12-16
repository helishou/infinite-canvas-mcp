// Run from backend: node --import tsx src/maintenance/canvas-collaboration-benchmark.ts
// Loopback only. Both projects and their history live in a disposable SQLite database.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function fixture(size: number) {
    const note = "从庙门朝南拍，石栏位于左侧，人物转入沿岸石路。".repeat(12);
    const makeNodes = (library: boolean) => Array.from({ length: size }, (_, index) => {
        const base = { id: `n${index}`, title: `节点 ${index}`, width: 300, height: 180,
            position: { x: index % 20 * 350, y: Math.floor(index / 20) * 230 } };
        if (library) return { ...base, type: "text", metadata: { content: note + index } };
        if (index % 10 === 0) return { ...base, type: "minimax-h3:video", metadata: {
            segments: Array.from({ length: 4 }, (_, j) => ({ id: `clip-${index}-${j}`, prompt: note + j, duration: 5, referenceBindings: [] })),
        } };
        if (index % 10 === 1) return { ...base, type: "text", metadata: { sharedAssetReference: {
            dramaId: "d", assetId: `ref-${index}`, sourceProjectId: "library", sourceNodeId: base.id,
        } } };
        return { ...base, type: "text", metadata: { content: note + index, texts: [{ id: "item", content: note + index }] } };
    });
    const connections = Array.from({ length: size - 1 }, (_, i) => ({ fromNodeId: `n${i}`, toNodeId: `n${i + 1}` }));
    return [{ id: "library", nodes: makeNodes(true), connections: [] }, { id: "episode", nodes: makeNodes(false), connections }];
}

async function run(size: number, warmups = 5, samples = 30) {
    const root = mkdtempSync(join(tmpdir(), "canvas-collab-bench-"));
    process.env.INFINITE_CANVAS_DATA_DIR = root;
    const { BackendDatabase } = await import("../db.js");
    const { startServer } = await import("../server.js");
    const db = new BackendDatabase(join(root, "bench.sqlite"));
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "bench", port: 0, origins: [] });
    const server = app.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const projects = fixture(size);
        for (const project of projects) db.createCanvasProject(project);
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/canvas/projects/episode`;
        const results: Record<string, unknown>[] = [];
        async function measure(scenario: string, path: string, body?: (i: number) => unknown) {
            const times: number[] = [];
            for (let i = 0; i < warmups + samples; i++) {
                const start = performance.now();
                const response = await fetch(url + path, { headers: { Authorization: "Bearer bench", "Content-Type": "application/json" },
                    ...(body ? { method: "POST", body: JSON.stringify(body(i)) } : {}) });
                const result = await response.json();
                const elapsed = performance.now() - start;
                assert.equal(response.status, 200, result.error);
                assert.equal(result.ok, true);
                if (body) assert.equal(result.revision, i + 1);
                if (i >= warmups) times.push(elapsed);
            }
            times.sort((a, b) => a - b);
            const ms = (q: number) => Number(times[Math.ceil(times.length * q) - 1].toFixed(3));
            results.push({ scenario, medianMs: ms(0.5), p95Ms: ms(0.95) });
        }
        await measure("changes-at-head", "/changes?afterRevision=0");
        await measure("shared-text", "/text?field=content&nodeId=n1");
        await measure("node-snapshot", '?view=nodes&nodeIds=["n1","n11","n2"]&includeConnections=false');
        await measure("h3-materials", "/nodes/n0/materials");
        await measure("move-delta", "/ops?response=delta", i => ({
            operationId: `move-${i}`, baseRevision: i, expectedRevision: i,
            operations: [{ type: "update_node", id: "n2", patch: { position: { x: i, y: 10 } } }],
        }));
        console.log(JSON.stringify({ sizePerProject: size, fixtureBytes: Buffer.byteLength(JSON.stringify(projects)), warmups, samples, results }, null, 2));
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run(1000);

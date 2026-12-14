import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as Y from "yjs";
import { resolveSharedAssetNode, type AssetNode } from "@basketikun/canvas-agent/shared-asset-reference";
import { BackendDatabase } from "../db.js";
import { readRawProject } from "../stores/canvas-project-storage.js";
import { readText, type CanvasTextTarget } from "./collaborative-text.js";

function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    let seed = 0x5c011ab;
    const pick = (bound: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % bound;
    return { db, pick };
}

test("indexed selection and Yjs reads agree with full ordered projection across shared sources, overrides and missing IDs", t => {
    const { db, pick } = fixture(t);
    const libraries = ["A", "B"].map(id => {
        const nodes = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, type: "text", metadata: { content: `${id}-正文-${i}😀` } }));
        db.createCanvasProject({ id, nodes });
        return { id, nodes };
    });
    const refs: AssetNode[] = Array.from({ length: 60 }, (_, i) => ({
        id: `r${i}`, type: "text", metadata: { sharedAssetReference: {
            assetId: `a${i}`, dramaId: "d", sourceProjectId: libraries[pick(2)].id, sourceNodeId: `s${pick(12)}`,
            ...(i % 3 === 0 ? { edits: { "metadata.content": { value: `本地-${i}` } } } : {}),
            ...(i % 4 === 0 ? { writeThrough: true } : {}),
        } },
    }));
    const connections = refs.slice(1).map((node, i) => ({ fromNodeId: refs[i].id, toNodeId: node.id }));
    db.createCanvasProject({ id: "p", globalPrompt: "总提示", nodes: [
        ...refs, { id: "text", type: "text", metadata: { texts: [{ id: "item", content: "项" }] } },
        { id: "h3", type: "minimax-h3:video", metadata: { segments: [{ id: "clip", prompt: "镜头", referenceBindings: [] }] } },
    ], connections });
    // Independent oracle: match both IDs using linear scans over the full source fixtures.
    const raw = readRawProject(db.db, "p")!;
    const nodes = (raw.nodes as AssetNode[]).map(node => {
        const ref = node.metadata?.sharedAssetReference;
        if (!ref) return node;
        const source = libraries.find(p => p.id === ref.sourceProjectId)?.nodes.find(n => n.id === ref.sourceNodeId);
        return source ? resolveSharedAssetNode(node, source) : { ...node, metadata: { ...node.metadata, sharedAssetMissing: true } };
    });
    const full = { ...raw, nodes };
    t.mock.method(db, "getCanvasProject", () => { throw new Error("Unexpected hydration"); });
    const prepare = db.db.prepare;
    t.mock.method(db.db, "prepare", function(this: typeof db.db, sql: string) {
        if (/FROM canvas_nodes\b/i.test(sql)) assert.match(sql, /AND node_id\s*(=|IN)/i, "source reads must also be scoped");
        return prepare.call(this, sql);
    });
    for (let trial = 0; trial < 80; trial++) {
        const ids = Array.from({ length: pick(16) }, () => `r${pick(66)}`);
        const includeConnections = Boolean(trial % 2);
        const actual = db.getCanvasProjectNodeSnapshot("p", ids, false, { includeConnections })!;
        assert.deepEqual(actual.nodes, nodes.filter(n => ids.includes(n.id)), `trial ${trial}`);
        assert.deepEqual(actual.connections, includeConnections ? connections.filter(c => ids.includes(c.fromNodeId) || ids.includes(c.toNodeId)) : []);
    }
    const targets: CanvasTextTarget[] = [
        { field: "globalPrompt" }, { nodeId: "text", field: "content", textItemId: "item" },
        { nodeId: "h3", field: "prompt", segmentId: "clip" },
        ...refs.map(node => ({ nodeId: node.id, field: "content" as const })),
    ];
    for (const target of targets) {
        const first = db.getCanvasText("p", target);
        const doc = new Y.Doc();
        Y.applyUpdate(doc, Buffer.from(first.state, "base64"));
        assert.equal(first.text, readText(full, target));
        assert.equal(doc.getText("text").toString(), first.text);
        assert.equal(first.stateVector, Buffer.from(Y.encodeStateVector(doc)).toString("base64"));
        doc.destroy();
        assert.deepEqual(db.getCanvasText("p", target), first);
    }
    assert.throws(() => db.getCanvasText("p", { field: "content", nodeId: "absent" }), /找不到节点/);
    assert.deepEqual(db.listCanvasTextSuggestions("p"), []);
    assert.deepEqual(db.getH3NodeMaterials("p", "h3"), []);
});

test("delta moves retain full receipts and cursor continuity without current reads or baseline replay", t => {
    const { db, pick } = fixture(t);
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "text", position: { x: 0, y: 0 }, metadata: { content: "a" } }], connections: [] });
    const hydrate = t.mock.method(db, "getCanvasProject");
    const prepare = db.db.prepare;
    let replayReads = 0;
    t.mock.method(db.db, "prepare", function(this: typeof db.db, sql: string) {
        if (/data_json FROM canvas_collaboration_checkpoints/.test(sql)) replayReads++;
        return prepare.call(this, sql);
    });
    const commands = Array.from({ length: 32 }, (_, i) => ({
        operations: [{ type: "update_node", id: "n", patch: { position: { x: pick(500), y: pick(500) } } }],
        context: { operationId: `move-${i}`, baseRevision: pick(i + 1) },
    }));
    const replies = commands.map(({ operations, context }, i) => {
        const result = db.applyCanvasProjectOperations("p", i, operations, context, "delta");
        assert.equal(result.revision, i + 1);
        assert.deepEqual(result.project, { id: "p", updatedAt: readRawProject(db.db, "p")!.updatedAt });
        return result;
    });
    for (let cursor = 0; cursor <= commands.length; cursor++) {
        const changes = db.readCanvasChanges("p", cursor);
        assert.equal(changes.reset, false);
        assert.equal("project" in changes, false);
        assert.deepEqual(changes.commits.map(c => [c.revision, c.operations, c.updatedAt]),
            replies.slice(cursor).map(r => [r.revision, r.operations, r.project.updatedAt]));
    }
    assert.equal(hydrate.mock.callCount(), 0);
    assert.equal(replayReads, 0);
    const { operations, context } = commands[2];
    assert.deepEqual(db.applyCanvasProjectOperations("p", 2, operations, context, "delta"), { ...replies[2], duplicated: true });
    const full = db.applyCanvasProjectOperations("p", 2, operations, context);
    assert.equal(full.project.revision, 3);
    assert.deepEqual((full.project.nodes as AssetNode[])[0].position, operations[0].patch.position);
    assert.throws(() => db.applyCanvasProjectOperations("p", 2, [], context, "delta"), { code: "OPERATION_ID_REUSED" });
    assert.throws(() => db.readCanvasChanges("p", -1), /afterRevision/);
    assert.throws(() => db.readCanvasChanges("absent", 0), /画布不存在/);
    const head = db.getCanvasProject("p");
    db.db.prepare("DELETE FROM canvas_operation_batches WHERE project_id='p' AND revision=12").run();
    for (const after of [0, 11, 33]) {
        assert.deepEqual(db.readCanvasChanges("p", after), { projectId: "p", revision: 32, reset: true, commits: [], project: head });
    }
    assert.equal(db.readCanvasChanges("p", 12).reset, false);
    assert.throws(() => db.applyCanvasProjectOperations("p", 32, [{ type: "delete_node", id: "n" }], { baseRevision: 11 }, "delta"), { code: "BASE_HISTORY_UNAVAILABLE" });
});

test("failed batches cannot leak nested catalog edits into the next unrelated write", t => {
    const { db, pick } = fixture(t);
    const catalog = [{ id: "keep" }];
    db.createCanvasProject({ id: "p", referenceCatalog: catalog, nodes: [], connections: [] });
    for (let i = 0; i < 12; i++) {
        const edit = pick(2) ? { type: "delete_reference_asset", assetId: "keep" }
            : { type: "upsert_reference_asset", asset: { id: `uncommitted-${i}` } };
        assert.throws(() => db.applyCanvasProjectOperations("p", i, [edit, { type: "update_node", id: "absent" }], { baseRevision: i }, "delta"), { code: "BASE_HISTORY_UNAVAILABLE" });
        db.applyCanvasProjectOperations("p", i, [{ type: "update_project", patch: { title: `title ${i}` } }], { baseRevision: i }, "delta");
        assert.deepEqual(readRawProject(db.db, "p")!.referenceCatalog, catalog);
    }
});

test("full, point and nested reads resolve fresh shared text even without a consumer revision bump", t => {
    const { db } = fixture(t);
    db.createCanvasProject({ id: "s", nodes: [{ id: "n", type: "text", metadata: { content: "before" } }] });
    const ref = { sourceProjectId: "s", sourceNodeId: "n", assetId: "a", dramaId: "d" };
    db.createCanvasProject({ id: "p", nodes: [{ id: "r", type: "text", metadata: { sharedAssetReference: ref } }] });
    const target = { nodeId: "r", field: "content" as const };
    assert.equal(readText(db.getCanvasProject("p")!, target), "before");
    const first = db.getCanvasText("p", target);
    db.applyCanvasProjectOperations("s", 0, [{ type: "update_node", id: "n", metadata: { content: "after" } }]);
    db.db.exec("BEGIN");
    assert.equal(db.getCanvasProjectRevision("p"), 0);
    assert.equal(readText(db.getCanvasProject("p")!, target), "after");
    assert.equal(readText(db.getCanvasProjectNodeSnapshot("p", ["r"])!, target), "after");
    const current = db.getCanvasText("p", target);
    assert.equal(current.documentId, first.documentId);
    assert.equal(current.text, "after");
    assert.equal(db.db.isTransaction, true);
    db.db.exec("ROLLBACK");
    assert.equal(db.getCanvasText("p", target).text, "after");
});

test("same-batch delete followed by edit still restores the base object exactly once", t => {
    const { db } = fixture(t);
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "text", title: "old", position: { x: 12, y: 8 }, metadata: { content: "base" } }], connections: [] });
    const result = db.applyCanvasProjectOperations("p", 0, [
        { type: "delete_node", id: "n" }, { type: "update_node", id: "n", patch: { title: "new" } },
    ], { baseRevision: 0 }, "delta");
    assert.deepEqual(result.operations.map(op => op.type), ["delete_node", "add_node", "update_node"]);
    const nodes = db.getCanvasProject("p")!.nodes as AssetNode[];
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].title, "new");
    assert.equal(nodes[0].metadata?.content, "base");
    assert.deepEqual(nodes[0].position, { x: 12, y: 8 });
});

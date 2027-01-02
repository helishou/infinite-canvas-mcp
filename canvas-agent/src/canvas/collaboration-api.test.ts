import assert from "node:assert/strict";
import test from "node:test";
import { canvasCommandBody, canvasOpsPath, canvasReceiptPath, parseCanvasCommandBody } from "./collaboration-api.js";
import { collaborationSchemas } from "./collaboration-contract.js";
import { assetLibraryPath, assetLibraryItemPath, assetPageSchema } from "./asset-library-api.js";
import { productionOwnerPath, productionReceiptPath } from "../drama/production-owner.js";

test("HTTP and MCP retain exact receipt revisions, opaque operation fields and escaped targets", () => {
    const ops = [{ type: "update_project", patch: { title: "中文", unknown: { nested: [null, 0] } } }];
    const body = canvasCommandBody({ operationId: "one", operations: ops, expectedRevision: 0, baseRevision: 1, strictRevision: true });
    const parsed = parseCanvasCommandBody(JSON.parse(JSON.stringify(body)), () => "unused");
    assert.deepEqual(parsed.operations, ops);
    assert.equal(parsed.expectedRevision, 0);
    assert.equal(parsed.baseRevision, 1);
    assert.equal(parsed.strictRevision, true);
    assert.equal(canvasOpsPath("a/b?c", "delta"), "/canvas/projects/a%2Fb%3Fc/ops?response=delta");
    assert.equal(canvasReceiptPath("a/b", "x/y"), "/canvas/projects/a%2Fb/ops/x%2Fy/receipt");
    assert.equal(parseCanvasCommandBody({ operations: ops, expectedRevision: "0" }, () => "legacy").operationId, "legacy");
    for (const malformed of [{ operations: [null] }, { operations: [{}] }, { operations: ops, baseRevision: "bad" }]) assert.throws(() => parseCanvasCommandBody(malformed, () => "bad"));
    const ordinary = { operationId: "ordinary", operations: [{ type: "add_node", nodeType: "image" }] };
    assert.equal(parseCanvasCommandBody(ordinary, () => "unused").operations.length, 1);
    assert.equal(collaborationSchemas.canvas_apply_commands.safeParse({ ...ordinary, projectId: "p", baseRevision: 0 }).success, false);
});

test("scene, episode and canvas use one explicit owner path without changing old addresses", () => {
    assert.equal(productionOwnerPath({ kind: "scene", id: "a/b" }), "/drama/scenes/a%2Fb/production");
    assert.equal(productionOwnerPath({ kind: "episode", id: "a/b" }), "/drama/episodes/a%2Fb/production");
    assert.equal(productionReceiptPath(productionOwnerPath({ kind: "canvas", id: "same" }), "op/a"), "/canvas/projects/same/production/operations/op%2Fa/receipt");
});

test("asset catalog shares scope filters, escaped IDs and pagination", () => {
    assert.equal(assetLibraryPath({ kind: "scene", dramaId: "d/a", folderId: "folder", page: 2 }, "summary"), "/canvas/assets?view=summary&kind=scene&folderId=folder&dramaId=d%2Fa&page=2");
    assert.equal(assetLibraryItemPath("a/b", { sourceProjectId: "p", sourceNodeId: "n" }), "/canvas/assets/a%2Fb?sourceProjectId=p&sourceNodeId=n");
    assert.equal(assetPageSchema.safeParse({ kind: "character", dramaId: "d" }).success, true);
});

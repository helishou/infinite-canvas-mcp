import assert from "node:assert/strict";
import test from "node:test";
import type { ImageAsset } from "@/stores/use-asset-store";
import type { CanvasNodeData } from "@/types/canvas";
import { canvasLibrarySaveAsset } from "./canvas-library-save";

const node: CanvasNodeData = {
    id: "source", type: "config", title: "Canvas node", position: { x: 10, y: 20 }, width: 200, height: 150, metadata: { smart: true },
};
const input = {
    kind: "image" as const, title: "Result", coverUrl: "", tags: [], dramaId: "drama",
    data: { dataUrl: "", storageKey: "one.png", width: 200, height: 150, mimeType: "image/png", bytes: 700 },
    metadata: { source: "canvas" },
};
const existing: ImageAsset = {
    ...input, id: "saved", title: "Earlier title", tags: ["costumes"], folderId: "folder", note: "approved", createdAt: "before", updatedAt: "then",
    metadata: { projectId: "project", nodeId: node.id, original: true },
};

test("re-saving a smart result preserves the matching library item's organization and source metadata", () => {
    const differentFile = { ...existing, id: "different", data: { ...existing.data, storageKey: "two.png" } };
    const differentDrama = { ...existing, id: "other", dramaId: "other" };
    const saved = canvasLibrarySaveAsset("project", node, input, [differentDrama, differentFile, existing]);
    assert.equal(saved.id, "saved");
    assert.equal(saved.title, "Result");
    assert.equal(saved.createdAt, "before");
    assert.deepEqual(saved.tags, ["costumes"]);
    assert.equal(saved.folderId, "folder");
    assert.equal(saved.note, "approved");
    assert.deepEqual(saved.metadata, { ...existing.metadata, source: "canvas" });
    const fresh = canvasLibrarySaveAsset("project", node, input, [differentDrama, differentFile]);
    assert.ok(fresh.id && fresh.id !== "different" && fresh.id !== "other");
    assert.deepEqual(fresh.tags, []);
});

test("ordinary nodes replace their media by source, while an explicit shared id survives a project change", () => {
    const image: CanvasNodeData = { ...node, type: "image", metadata: {} };
    const replacement = { ...input, data: { ...input.data, storageKey: "replacement.png" } };
    const updated = canvasLibrarySaveAsset("project", image, replacement, [existing]);
    assert.equal(updated.id, "saved");
    assert.equal(updated.title, "Canvas node");
    assert.notEqual(canvasLibrarySaveAsset("other", image, replacement, [existing]).id, "saved");
    const linked = { ...image, metadata: { sharedLibraryAssetId: "saved" } };
    assert.equal(canvasLibrarySaveAsset("other", linked, replacement, [existing]).id, "saved");
});

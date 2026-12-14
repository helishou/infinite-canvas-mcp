import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasNodeData, CanvasNodeImage } from "@/types/canvas";
import { removeBatchItem, restoreOutfitVersion } from "./canvas-batch-items";

const base = { id: "actor", type: "character", title: "Actor", position: { x: 0, y: 0 }, width: 100, height: 100 };
function outfit(name: string) {
    return { name, url: name + ".png", storageKey: name, width: 800, height: 600, bytes: 5000, mimeType: "image/png", outfit: name, outfitDescription: "" };
}

test("deleting an outfit retains the visible primary and cannot remove the last slot", () => {
    const node: CanvasNodeData = { ...base, metadata: { characterImages: [outfit("a"), outfit("b"), outfit("c")], characterPrimaryIndex: 2 } };
    assert.equal(removeBatchItem(node, "missing"), node);
    const first = removeBatchItem(node, "0");
    assert.equal(first.metadata?.characterPrimaryIndex, 1);
    assert.equal(first.metadata?.content, "c.png");
    const second = removeBatchItem(first, "1");
    assert.equal(second.metadata?.characterPrimaryIndex, 0);
    assert.equal(second.metadata?.storageKey, "b");
    assert.equal(removeBatchItem(second, "0"), second);
    assert.equal(node.metadata?.characterImages?.length, 3);
});

test("outfit restore exchanges versions without mutating the source or losing the next replacement target", () => {
    const original = { ...outfit("b"), history: [outfit("v1"), outfit("v2")] };
    const node: CanvasNodeData = { ...base, metadata: { characterImages: [outfit("a"), original] } };
    assert.equal(restoreOutfitVersion(node, 1, 2), node);
    const restored = restoreOutfitVersion(node, 1, 0);
    assert.equal(restored.metadata?.characterImages?.[1].url, "v1.png");
    assert.equal(restored.metadata?.characterGenerationTargetIndex, 1);
    assert.equal(restored.metadata?.characterPrimaryIndex, 1);
    assert.equal(restoreOutfitVersion(restored, 1, 1).metadata?.characterImages?.[1].url, "b.png");
    assert.deepEqual(original.history, [outfit("v1"), outfit("v2")]);
});

test("deleting an active result clears history selection without changing the smart generation count", () => {
    const images: CanvasNodeImage[] = ["a", "b"].map(id => ({
        id, status: "success", content: id + ".png", naturalWidth: 200, naturalHeight: 300, bytes: 4096, mimeType: "image/png",
    }));
    const node: CanvasNodeData = { ...base, type: "config", metadata: {
        images, count: 4, smart: true, primaryImageId: "a", activeImageHistoryId: "a", activeImageHistoryExplicit: true,
    } };
    const next = removeBatchItem(node, "a").metadata;
    assert.equal(next?.primaryImageId, "b");
    assert.equal(next?.activeImageHistoryId, null);
    assert.equal(next?.activeImageHistoryExplicit, false);
    assert.equal(next?.count, 4);
    assert.equal(removeBatchItem({ ...node, type: "image" }, "a").metadata?.count, 1);
});

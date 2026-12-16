import assert from "node:assert/strict";
import test from "node:test";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeImage } from "@/types/canvas";
import { retryImageSelection, reusableImageTask } from "./canvas-generation-retry";

function result(id: string): CanvasNodeImage {
    return {
        id, status: "success", bytes: 1, content: id, mimeType: "image/png", naturalWidth: 1, naturalHeight: 1,
        generationSnapshot: {
            createdAt: "2026-01-01", prompt: id, model: "saved-" + id, effectivePrompt: id, count: 1,
            references: id === "A" ? [{ id, name: id, type: "image/png", storageKey: id }] : [],
        },
    };
}

test("重试智能节点默认使用实时配置，显式历史和逐图重试沿用选定快照，不覆盖节点", () => {
    const metadata = {
        smart: true, model: "live", primaryImageId: "A", activeImageHistoryId: "B",
        images: [result("A"), result("B")],
    };
    const node: CanvasNodeData = {
        id: "n", type: CanvasNodeType.Config, title: "n", position: { x: 0, y: 0 }, width: 160, height: 90, metadata,
    };
    assert.equal(retryImageSelection(node).selectedImageHistory, undefined);
    assert.equal(retryImageSelection(node).savedImageMetadata, metadata);
    const pinned = { ...node, metadata: { ...metadata, activeImageHistoryExplicit: true } };
    assert.equal(retryImageSelection(pinned).savedImageMetadata?.model, "saved-B");
    assert.equal(retryImageSelection(pinned, "A").savedImageMetadata?.generationType, "edit");
    assert.equal(retryImageSelection(pinned, "deleted").savedImageMetadata?.model, "live");
    assert.equal(retryImageSelection({ ...node, type: CanvasNodeType.Image }).savedImageMetadata?.model, "saved-A");
    assert.equal(retryImageSelection({ ...node, type: CanvasNodeType.Video }, "A").savedImageMetadata, undefined);
    assert.equal(metadata.model, "live");
});

test("只有同画布且归属于该结果或源节点的失败 / 取消图片任务可以复用", () => {
    const task = { id: "t", progress: 0, kind: "canvas-image", projectId: "p", nodeId: "target", status: "failed" as const };
    assert.ok(reusableImageTask(task, "p", "target", "source"));
    assert.ok(reusableImageTask({ ...task, status: "cancelled", input: { sourceNodeId: "source" } }, "p", "other", "source"));
    assert.equal(reusableImageTask(task, "other", "target", "source"), false);
    assert.equal(reusableImageTask(task, "p", "other", "source"), false);
    assert.equal(reusableImageTask({ ...task, status: "running" }, "p", "target", "source"), false);
    assert.equal(reusableImageTask({ ...task, kind: "canvas-video" }, "p", "target", "source"), false);
});

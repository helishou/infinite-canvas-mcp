import assert from "node:assert/strict";
import test from "node:test";
import { groupLookImagesByNode, type LookImage } from "./studio-look-writeback";

const img = (storageKey: string, node?: string): LookImage => ({ storageKey, ...(node ? { _srcNodeId: node, _srcCanvasId: "canvas", _srcRevision: 3 } : {}) });

test("删除造型后，被删空的来源节点仍进入写回列表且图片为空", () => {
    const owner = {
        nodeId: "main-node", canvasId: "canvas", canvasRevision: 3,
        images: [img("base", "main-node"), img("form-a", "form-node-a"), img("form-b", "form-node-b")],
    };
    const groups = groupLookImagesByNode(owner, [img("base", "main-node")]);
    const empty = groups.find(g => g.nodeId === "form-node-b");
    assert.ok(empty, "被删光的来源节点必须存在");
    assert.deepEqual(empty.images, []);
    assert.equal(empty.canvasId, "canvas");
    assert.equal(empty.revision, 3);
    assert.equal(groups.find(g => g.nodeId === "main-node")?.images.length, 1);
});

test("新增的无来源图写到主卡节点", () => {
    const owner = { nodeId: "main-node", canvasId: "canvas", canvasRevision: 5, images: [img("base", "main-node")] };
    const groups = groupLookImagesByNode(owner, [img("base", "main-node"), img("new")]);
    assert.deepEqual(groups.map(g => [g.nodeId, g.images.length]), [["main-node", 2]]);
});

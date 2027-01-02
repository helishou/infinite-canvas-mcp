import assert from "node:assert/strict";
import test from "node:test";
import { reorderReferenceIds } from "./studio-clip-references";

test("提交预览拖动排序：把被拖的参考绑定位到目标所在位置，其余保持相对顺序", () => {
    const order = ["river", "layout", "actor", "dragon"];
    assert.deepEqual(reorderReferenceIds(order, "dragon", "river"), ["dragon", "river", "layout", "actor"]);
    assert.deepEqual(reorderReferenceIds(order, "river", "dragon"), ["layout", "actor", "dragon", "river"]);
    assert.equal(reorderReferenceIds(order, "layout", "layout"), null, "原地放下不写新顺序");
    assert.equal(reorderReferenceIds(order, "missing", "river"), null);
    assert.equal(reorderReferenceIds(order, "river", "missing"), null);
    assert.deepEqual(order, ["river", "layout", "actor", "dragon"], "纯函数不得改入参");
});
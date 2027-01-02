import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("Studio删除使用原始卡片身份与严格画布事务，不使用展示归并后的资产ID", () => {
    const file = fileURLToPath(new URL("./studio-cast-panel.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");
    assert.match(source, /rawEntries\.find\(entry => entry\.key === current\.key\)/);
    assert.match(source, /onClick=\{handleDelete\}/);
    assert.match(source, /type: "delete_node", id: matches\[0\]\.id/);
    assert.match(source, /strictRevision: true/);
    assert.doesNotMatch(source, /设定本体不可删除/);
});

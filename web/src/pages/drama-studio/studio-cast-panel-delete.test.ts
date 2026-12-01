import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 静态回归：按影策口径，设定本体不可删，制作台不得再提供 delete_director_asset 入口。 */
test("studio-cast-panel 不提供删除设定本体入口", () => {
    const file = fileURLToPath(new URL("./studio-cast-panel.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /type: "delete_director_asset"/);
    assert.doesNotMatch(source, /onClick=\{handleDelete\}/);
    assert.match(source, /设定本体不可删除（与影策一致）/);
});

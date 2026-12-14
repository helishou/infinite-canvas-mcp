import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 静态回归：asset_card patch 只能写白名单字段，entity_id / asset_name 会触发 400 unrecognized_key。 */
test("生成参考图不向 asset_card patch 写 entity_id / asset_name", () => {
    const file = fileURLToPath(new URL("./studio-cast-panel.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /entity_id: current\.entityId/);
    assert.doesNotMatch(source, /asset_name: current\.name/);
    assert.match(source, /entity: "asset_card", id: current\.assetId, patch: \{ prompt: finalPrompt \}/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { scenePaletteBlocksForReferences } from "./scene-generation-context.js";

test("formal scene references scope palette context without name guessing", () => {
    const scenes = [
        { id: "first", title: "Same name", metadata: { productionAssetId: "asset-a", sceneColorCardPrompt: "blue-only" } },
        { id: "second", title: "Same name", metadata: { productionAssetId: "asset-b", sceneColorCardPrompt: "red-only" } },
    ];
    assert.deepEqual(scenePaletteBlocksForReferences(scenes, [{ role: "scene", assetId: "asset-b" }], {}), ["【场景色彩：Same name】\nred-only"]);
    assert.deepEqual(scenePaletteBlocksForReferences(scenes, [{ role: "scene", assetId: "asset-a" }], {}), ["【场景色彩：Same name】\nblue-only"]);
    assert.deepEqual(scenePaletteBlocksForReferences(scenes, [{ role: "scene", assetId: "unregistered" }], {}), []);
    assert.equal(scenePaletteBlocksForReferences(scenes, [], {}).length, 2);
});

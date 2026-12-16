import assert from "node:assert/strict";
import test from "node:test";

import { productionWorkspaceRequest } from "./production-workspace-contract.js";

test("source hashing needs no production owner and rejects non-object sources", () => {
    assert.deepEqual(productionWorkspaceRequest("production_hash_source", { source: { brief: "x" } }), {
        method: "POST", path: "/canvas/production/hash", body: { source: { brief: "x" } },
    });
    for (const input of [{}, { source: null }, { source: [] }, { source: "x" }, { source: {}, id: "unrelated" }]) {
        assert.throws(() => productionWorkspaceRequest("production_hash_source", input));
    }
});

test("retired scene production tools cannot resolve backend operations", () => {
    for (const name of [
        "production_get_scene_production", "production_edit_scene_production", "production_publish_scene_production",
        "production_get_scene_readiness", "production_list_scene_versions", "production_get_scene_version", "production_restore_scene_production",
    ]) assert.equal(productionWorkspaceRequest(name, { sceneId: "SC/01" }), undefined, name);
});

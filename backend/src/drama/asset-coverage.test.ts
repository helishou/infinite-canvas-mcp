import assert from "node:assert/strict";
import test from "node:test";
import { assetCoverage } from "./asset-coverage.js";
import { propRefsOf } from "./shot-refs.js";

test("coverage records scene, cast, props and shot membership, with no narrator asset", () => {
    const source = {
        character_registry: [{ id: "C", name: "村长", aliases: ["老赵"] }, { id: "D", name: "医生" }],
        scene_registry: [{ id: "S", name: "卫生室" }],
        asset_plan: [{ id: "CA", kind: "character", entity_id: "C", asset_name: "村长", sharedSource: { assetId: "CA" } }],
        asset_cards: [{ id: "CA", asset_kind: "character" }],
        shots: [{ id: "s1", characters: ["C", "D"], scene_id: "S", hermesPropNames: ["病历本"], dialogues: [{ speaker: "老赵" }, { speaker: "旁白" }] },
            { id: "s2", characters: ["C"], scene_id: "S" }],
    };
    const report = assetCoverage(source);
    assert.equal(report.length, 4);
    const get = (name: string) => report.find(row => row.name === name)!;
    assert.deepEqual(get("村长").shotIds, ["s1", "s2"]);
    assert.equal(get("村长").status, "registered"); assert.equal(get("村长").shared, true);
    assert.equal(get("医生").entityId, "D"); assert.equal(get("医生").status, "missing");
    assert.equal(get("卫生室").kind, "scene"); assert.equal(get("病历本").kind, "prop");
    assert.equal(get("病历本").status, "missing");
});

test("same display name is not an identity, different kinds and IDs are preserved", () => {
    const report = assetCoverage({ character_registry: [{ id: "a", name: "阿青" }, { id: "b", name: "阿青" }],
        asset_plan: [{ id: "pa", kind: "character", entity_id: "a", asset_name: "阿青" }, { id: "pb", kind: "character", entity_id: "b", asset_name: "阿青" }, { id: "P", kind: "prop", asset_name: "阿青" }],
        asset_cards: [{ id: "pa", asset_kind: "character" }, { id: "pb", asset_kind: "character" }, { id: "P", asset_kind: "prop" }],
        shots: [{ id: "s", characters: ["a", "b"], dialogues: [{ speaker: "阿青" }] }] }, { s: { assetIds: ["P"] } });
    assert.deepEqual(report.filter(r => r.status === "registered").map(r => r.assetId).sort(), ["P", "pa", "pb"]);
    assert.ok(report.some(r => r.status === "ambiguous" && r.kind === "character"));
});

test("explicit sceneAssetId outranks script occurrence, unknown ID is never a new name", () => {
    const report = assetCoverage({ scene_registry: [{ id: "S", name: "村委会" }], shots: [{ id: "a", scene_id: "chapter", characters: ["unknown-id"] }] }, { a: { sceneAssetId: "S" } });
    assert.equal(report.find(r => r.kind === "scene")?.entityId, "S");
    assert.equal(report.find(r => r.kind === "character")?.status, "unresolved");
    assert.ok(!report.some(r => r.name === "chapter"));
});

test("planned props are available before a card is materialized, repeated IDs do not multiply", () => {
    assert.deepEqual(propRefsOf({ asset_plan: [{ id: "a", kind: "prop", asset_name: "病历本" }, { id: "b", kind: "prop", asset_name: "印章" }], asset_cards: [{ id: "a", asset_kind: "prop" }] }), [{ id: "a", name: "病历本" }, { id: "b", name: "印章" }]);
});

test("scene and prop with same name have distinct coverage; explicit unknown source is not merged", () => {
    const report = assetCoverage({shots:[{id:"s",scene:"门牌",hermesPropNames:["门牌"],characters:["C"]}]});
    assert.deepEqual(report.map(r=>[r.kind,r.name,r.status]),[["character","C","unresolved"],["scene","门牌","missing"],["prop","门牌","missing"]]);
});

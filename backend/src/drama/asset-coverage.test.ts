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

test("verified scene ID wins over ambiguous name; invalid explicit override cannot borrow another scene", () => {
    const source = { scene_registry:[{id:"A",name:"卫生室"},{id:"B",name:"卫生室"}],
        asset_plan:[{id:"PA",kind:"scene",entity_id:"A",asset_name:"卫生室"},{id:"PB",kind:"scene",entity_id:"B",asset_name:"卫生室"}],
        asset_cards:[{id:"PA",asset_kind:"scene"},{id:"PB",asset_kind:"scene"}],
        shots:[{id:"s",scene_id:"A",hermesSceneName:"卫生室"}] };
    const report=assetCoverage(source);
    assert.deepEqual(report.filter(d=>d.shotIds.includes("s")).map(d=>[d.assetId,d.status]),[["PA","registered"]]);
    const invalid=assetCoverage(source,{s:{sceneAssetId:"unknown"}});
    assert.deepEqual(invalid.filter(d=>d.shotIds.includes("s")).map(d=>[d.name,d.status]),[["unknown","unresolved"]]);
});
test("voice-only character without an image remains informational; a later visible shot requires the asset", () => {
    const source={ character_registry:[{id:"voice",name:"广播员"}],
        shots:[{id:"s1",offscreen_character_ids:["voice"],dialogues:[{speaker:"广播员",text:"请注意"}]}]};
    const report=assetCoverage(source);
    assert.equal(report.length,1);
    assert.equal(report[0].requiresImage,false);
    assert.deepEqual(report[0].voiceShotIds,["s1"]);
    const visible=assetCoverage({...source,shots:[...source.shots,{id:"s2",characters:["voice"]}]});
    assert.equal(visible[0].requiresImage,true);
    assert.deepEqual(visible[0].visualShotIds,["s2"]);
    assert.deepEqual(visible[0].voiceShotIds,["s1"]);
});

test("registered voice-only plan remains voice-only; broken visible Subject is explicit; context scene needs a picture",()=>{
    const source={character_registry:[{id:"speaker",name:"播音员"}],scene_registry:[{id:"room",name:"房间"}],
        asset_plan:[{id:"voice-asset",kind:"character",entity_id:"speaker",asset_name:"播音员"},{id:"room-asset",kind:"scene",entity_id:"room",asset_name:"房间"}],
        asset_cards:[{id:"voice-asset",asset_kind:"character"},{id:"room-asset",asset_kind:"scene"}],
        subject_registry:[{id:"voice",entityRef:{kind:"character",id:"speaker"}},{id:"space",entityRef:{kind:"scene",id:"room"}}],
        shots:[{id:"s",subject_usages:[{subjectId:"voice",presentation:"offscreen_voice"},{subjectId:"unknown",presentation:"visible"},{subjectId:"space",presentation:"state_context",referencePurpose:["environment"]}]}]};
    const report=assetCoverage(source);
    assert.equal(report.find(d=>d.assetId==="voice-asset")?.requiresImage,false);
    assert.equal(report.find(d=>d.assetId==="room-asset")?.requiresImage,true);
    assert.equal(report.find(d=>d.name==="unknown")?.status,"unresolved");
});

test("Hermes partially registered cast still declares the late character demand", () => {
    const source={character_registry:[{id:"a",name:"甲"}],asset_plan:[{id:"pa",kind:"character",entity_id:"a",asset_name:"甲"}],
        asset_cards:[{id:"pa",asset_kind:"character"}],shots:[{id:"s",characters:["a"],hermesReferenceTraceMode:"unresolved",hermesCharacterNames:["乙"]}]};
    const report=assetCoverage(source);
    assert.equal(report.find(d=>d.name==="乙")?.status,"missing");
    assert.deepEqual(report.find(d=>d.name==="甲")?.shotIds,["s"]);
});

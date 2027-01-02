import assert from "node:assert/strict";
import test from "node:test";
import { entityAliases, entitySubjectPictureBinding, removedSubjectEntityNodeOperations } from "./entity-nodes.js";

test("角色别名读档案行的 identity.aliasNames/aliases（不是 director.source 顶层）", () => {
    const row = { id: "entity-character-1egt4u1", name: "红衣女子", identity: JSON.stringify({ aliasNames: ["蟒妻", "蛇妻"], aliases: ["红衣"] }) };
    assert.deepEqual(entityAliases({}, row, undefined, undefined), ["蟒妻", "蛇妻", "红衣"]);
    // 旧稿把 identity 存成对象也要能读。
    assert.deepEqual(entityAliases({}, { identity: { aliases: ["蟒妻"] } }, undefined, undefined), ["蟒妻"]);
    // 节点上已有的别名并入并去重。
    assert.deepEqual(entityAliases({}, row, undefined, { metadata: { characterAliases: ["蟒妻", "阿蟒"] } }), ["蟒妻", "阿蟒", "蛇妻", "红衣"]);
});

test("主体没有任何图片绑定时按实体节点补一条身份绑定", () => {
    const source = { subject_registry: [{ id: "S1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "C1" }, pictureBindings: [] }] };
    const op = entitySubjectPictureBinding(source, { kind: "episode", id: "ep" }, "character", "C1", "CANVAS_EP", "NODE_C", "asset-char-c1");
    assert.ok(op && op.type === "upsert_director_subject");
    const bindings = (op.subject as any).pictureBindings;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].assetId, "asset-char-c1");
    assert.deepEqual(bindings[0].sourceNode, { projectId: "CANVAS_EP", nodeId: "NODE_C" });
    assert.deepEqual(bindings[0].provides, ["identity"]);
    assert.deepEqual(bindings[0].defaultFor, ["identity"]);
    // 已有指向同一节点的绑定时不重复写。
    assert.equal(entitySubjectPictureBinding({ subject_registry: [{ ...source.subject_registry[0], pictureBindings: bindings }] },
        { kind: "episode", id: "ep" }, "character", "C1", "CANVAS_EP", "NODE_C", "asset-char-c1"), undefined);
});

test("layout preserves selected identities and costume media; only a missing identity is added",()=>{
 const owner={kind:"episode" as const,id:"ep"};
 const pin={id:"pin",assetId:"primary",sourceNode:{projectId:"ep",nodeId:"other"},selection:{mode:"selected_result",resultId:"old"},provides:["identity"]};
 const costume={...pin,id:"outfit",assetId:"borrowed",provides:["outfit"]};
 const apply=(bindings:unknown[])=>entitySubjectPictureBinding({subject_registry:[{id:"S",entityRef:{ownerKind:"episode",ownerId:"ep",kind:"character",id:"C"},pictureBindings:bindings}]},owner,"character","C","ep","real","primary");
 assert.equal(apply([pin,costume]),undefined);
 const added=apply([costume])!.subject.pictureBindings;
 assert.deepEqual(added[0],costume);assert.deepEqual(added[1].provides,["identity"]);assert.equal(apply(added),undefined);
});

test("removing a subject registration from the shared canvas does not delete its library card",()=>{
 const owner={kind:"canvas" as const,id:"lib"}, entityRef={ownerKind:"canvas",ownerId:"lib",kind:"character",id:"CHAR"};
 const physical={nodes:[{id:"source",metadata:{productionEntity:{ownerKind:"canvas",ownerId:"lib",kind:"character",entityId:"CHAR"},sharedLibraryAssetId:"MANUAL"}}]};
 const before={director:{source:{subject_registry:[{id:"S",entityRef}]}}}, after={director:{source:{subject_registry:[]}}};
 assert.deepEqual(removedSubjectEntityNodeOperations(physical,before as any,after as any,owner,true),[]);
});


test("legacy scene and prop purposes reuse only one proven live binding, without shadowing authored references", () => {
    const owner = { kind: "episode" as const, id: "ep" };
    for (const kind of ["scene", "prop"] as const) {
        const legacyPurpose = kind === "scene" ? "scene" : "identity";
        const modernPurpose = kind === "scene" ? "environment" : "prop";
        const apply = (pictureBindings: unknown[]) => entitySubjectPictureBinding({
            subject_registry: [{ id: "S", entityRef: { ownerKind: "episode", ownerId: "ep", kind: kind === "prop" ? "asset" : kind, id: "E" }, pictureBindings }],
        }, owner, kind, "E", "canvas", "entity", "asset");
        const legacy = { id: "legacy", assetId: "asset", sourceNode: { projectId: "canvas", nodeId: "old" },
            selection: { mode: "node_selection" }, provides: [legacyPurpose], defaultFor: [legacyPurpose],
            retain: ["原文"], exclude: ["原排除"], applicableState: { state: "原条件" } };
        const rebound = apply([legacy])!.subject.pictureBindings;
        assert.deepEqual(rebound, [{ ...legacy, sourceNode: { projectId: "canvas", nodeId: "entity" } }]);
        assert.equal(apply(rebound), undefined);
        const pinned = { ...legacy, selection: { mode: "selected_result", resultId: "historic" } };
        assert.equal(apply([pinned]), undefined);
        assert.equal(apply([{ ...legacy, provides: [legacyPurpose, "clothing"] }]), undefined);
        assert.equal(apply([{ ...legacy, assetId: "lender" }]), undefined);
        assert.equal(apply([{ ...legacy, sourceNode: { projectId: "elsewhere", nodeId: "old" } }]), undefined);
        assert.equal(apply([legacy, { ...legacy, id: "other-legacy" }]), undefined);
        const modern = { ...legacy, id: "modern", provides: [modernPurpose], defaultFor: [modernPurpose] };
        assert.deepEqual(apply([pinned, modern])!.subject.pictureBindings, [pinned, { ...modern, sourceNode: { projectId: "canvas", nodeId: "entity" } }]);
    }
});

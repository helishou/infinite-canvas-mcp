import assert from "node:assert/strict";
import test from "node:test";
import { entityAliases, entitySubjectPictureBinding } from "./entity-nodes.js";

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

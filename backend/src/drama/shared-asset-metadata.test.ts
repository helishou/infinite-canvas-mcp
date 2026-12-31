import assert from "node:assert/strict";
import test from "node:test";
import { alignedMetadataSnapshot, diagnoseSharedAssetMetadata, diffSharedAssetMetadata, draftAssetMetadataPatch, sharedNodeMetadataPatch } from "./shared-asset-metadata.js";

const node = (title: string, description: string, prompt = "") => ({ id: "n1", type: "character", title, metadata: { description, prompt } });

test("无基线且制作稿有值：推送到共享节点，不反向拉取", () => {
    const plan = { id: "A", asset_name: "崇良", description: "白衣书生" };
    const diff = diffSharedAssetMetadata(plan, node("旧名", "旧描述"));
    assert.deepEqual(diff.push, { title: "崇良", description: "白衣书生" });
    assert.deepEqual(diff.pull, {});
    assert.deepEqual(sharedNodeMetadataPatch(diff), { title: "崇良", metadata: { description: "白衣书生" } });
});

test("基线证明只有共享节点被改过：拉回制作稿", () => {
    const plan = { id: "A", asset_name: "旧名", description: "旧描述" };
    const baseline = { title: "旧名", description: "旧描述", prompt: "" };
    const diff = diffSharedAssetMetadata(plan, node("新名", "新描述"), baseline);
    assert.deepEqual(diff.pull, { title: "新名", description: "新描述" });
    assert.deepEqual(diff.push, {});
    assert.deepEqual(draftAssetMetadataPatch(diff), { asset_name: "新名", description: "新描述" });
});

test("基线证明只有制作稿被改过：推送且不动制作稿", () => {
    const plan = { id: "A", asset_name: "新名", description: "旧描述" };
    const baseline = { title: "旧名", description: "旧描述", prompt: "" };
    const diff = diffSharedAssetMetadata(plan, node("旧名", "旧描述"), baseline);
    assert.deepEqual(diff.push, { title: "新名" });
    assert.deepEqual(draftAssetMetadataPatch(diff), undefined);
});

test("双方都改过：标记冲突，不自动覆盖任何一边", () => {
    const plan = { id: "A", asset_name: "库里新名", description: "旧" };
    const baseline = { title: "旧名", description: "旧", prompt: "" };
    const diff = diffSharedAssetMetadata(plan, node("画布新名", "旧"), baseline);
    assert.equal(diff.conflict, true);
    assert.deepEqual(diff.push, {});
    assert.deepEqual(diff.pull, {});
});

test("一致时两个补丁都是 undefined，不产生无意义写入", () => {
    const plan = { id: "A", asset_name: "崇良", description: "白衣" };
    const diff = diffSharedAssetMetadata(plan, node("崇良", "白衣"));
    assert.deepEqual(diff.push, {});
    assert.deepEqual(sharedNodeMetadataPatch(diff), undefined);
    assert.deepEqual(draftAssetMetadataPatch(diff), undefined);
});

test("对齐快照取合并后的值，供下一次比对当基线", () => {
    const plan = { id: "A", asset_name: "库里名", description: "" };
    const diff = diffSharedAssetMetadata(plan, node("画布名", "画布描述"));
    assert.deepEqual(alignedMetadataSnapshot(plan, node("画布名", "画布描述"), diff),
        { title: "库里名", description: "画布描述", prompt: "" });
});

test("stale draft visual prose cannot be pushed over an explicitly locked portrait, including missing media", () => {
 const source = {...node("演员","锁定后的说明","锁定提示"),metadata:{ description:"锁定后的说明", prompt:"锁定提示",characterImages:[{locked:true,storageKey:"image:missing"}]}};
 const plan = {asset_name:"演员",description:"老外貌",prompt:"老造型"};
 const diff = diffSharedAssetMetadata(plan,source);
 assert.deepEqual(diff.push,{});
 assert.equal(sharedNodeMetadataPatch(diff),undefined);
 assert.deepEqual(plan,{asset_name:"演员",description:"老外貌",prompt:"老造型"});
});

test("共享审计检查权威类型字段；旧显示字段与格式差异不需要改绑定或重写",()=>{
 const plan={asset_name:"Room",description:"Line 1\nLine 2",prompt:"Keep this"};
 const source={id:"room",type:"scene",title:"Historical title",metadata:{sceneName:"Room",sceneDescription:"Line 1\r\nLine 2",description:"old cache",prompt:" Keep this "}};
 const report=diagnoseSharedAssetMetadata(plan,source);
 assert.equal(report.requiresReview,false);
 assert.deepEqual(report.differences.map(({field,disposition})=>[field,disposition]),[["title","display_projection_only"],["description","display_projection_only"],["prompt","formatting_only"]]);
 assert.deepEqual(report.differences[1],{field:"description",disposition:"display_projection_only",draft:"Line 1\nLine 2",shared:"Line 1\nLine 2",projected:"old cache"});
 // This is a new read-only diagnosis, not a change to writer semantics.
 assert.ok(diffSharedAssetMetadata(plan,source).push.description);
});

test("共享审计只凭完整字段基线区分单边变化、双方冲突、未知和主动清空",()=>{
 const plan={asset_name:"New draft title",description:"Old description",prompt:"Draft prompt"};
 const source=node("Old title","New shared description","Shared prompt");
 const baseline={title:"Old title",description:"Old description",prompt:"Old prompt"};
 const report=diagnoseSharedAssetMetadata(plan,source,baseline);
 assert.deepEqual(report.differences.map(({field,disposition})=>[field,disposition]),[["title","draft_changed"],["description","shared_changed"],["prompt","both_changed"]]);
 assert.equal(report.requiresReview,true);
 // Missing per-field evidence is unknown, not inferred baseline empty.
 const partial=diagnoseSharedAssetMetadata(plan,source,{title:"Old title"});
 assert.equal(partial.differences[1].disposition,"unproven");
 assert.equal(partial.differences[2].disposition,"unproven");
 assert.equal(diagnoseSharedAssetMetadata({...plan,prompt:""},source,{...baseline,prompt:"Shared prompt"}).differences[2].disposition,"clear_review_required");
});

test("locked or historically confirmed character appearance differences stay visible but protected",()=>{
 const plan={asset_name:"Actor",description:"Historical appearance",prompt:"Historical prompt"};
 const source={...node("Actor","Current appearance","Current prompt"),metadata:{characterDescription:"Current appearance",prompt:"Current prompt",characterImages:[{locked:true,storageKey:"image:missing"}]}};
 for(const [portrait,protectedByReview] of [[source,false],[node("Actor","Current appearance","Current prompt"),true]] as const){
  const report=diagnoseSharedAssetMetadata(plan,portrait,undefined,protectedByReview);
  assert.equal(report.requiresReview,false);
  assert.deepEqual(report.differences.map(({field,disposition})=>[field,disposition]),[["description","protected"],["prompt","protected"]]);
 }
});

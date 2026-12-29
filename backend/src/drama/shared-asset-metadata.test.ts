import assert from "node:assert/strict";
import test from "node:test";
import { alignedMetadataSnapshot, diffSharedAssetMetadata, draftAssetMetadataPatch, sharedNodeMetadataPatch } from "./shared-asset-metadata.js";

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

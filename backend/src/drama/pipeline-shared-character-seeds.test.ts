import assert from "node:assert/strict";
import test from "node:test";
import { buildReusedCharacterSeeds } from "./pipeline.js";

const hash = (value: string) => Buffer.from(value).toString("hex").slice(0, 12);

test("复用角色的建档种子：名字/别名命中共享画布时带上 sharedSource（本集不再新建独立档案）", () => {
    const known = [{ name: "蟒妻", aliases: ["红衣女子", "蛇妻"], id: "asset-x", entityId: "entity-x" }];
    const shared = new Map([["红衣女子".toLocaleLowerCase("zh-CN").replace(/[\s·•・._-]+/g, "").trim(), { dramaId: "d", assetId: "asset-x", sourceProjectId: "shared-canvas", sourceNodeId: "shared-node-x" }]]);
    const seeds = buildReusedCharacterSeeds(known as never, hash, shared as never);
    assert.deepEqual(seeds[0].plan.sharedSource, { dramaId: "d", assetId: "asset-x", sourceProjectId: "shared-canvas", sourceNodeId: "shared-node-x" });
    assert.equal(seeds[0].registry.id, "entity-x");
});

test("复用角色的建档种子：没有共享命中时不写 sharedSource（维持本集自带档案）", () => {
    const seeds = buildReusedCharacterSeeds([{ name: "蟒妻", aliases: [], id: "asset-x", entityId: "entity-x" }] as never, hash);
    assert.equal(seeds[0].plan.sharedSource, undefined);
});

test("shared extraction keeps identity prose and voice, but confirmed visual authoring no longer follows extracted appearance", async () => {
    const { DramaPipeline } = await import("./pipeline.js");
    const pipeline: any = Object.create(DramaPipeline.prototype);
    const candidate = { assetId:"canonical-id", kind:"character", name:"角色甲", description:"旧外貌：蓝衣；身份：管家",
        sourceRole:"canonical", sourceProjectId:"shared",sourceNodeId:"canonical-node",
        portraitAuthority:{status:"confirmed",primaryStorageKey:"image:portrait",portraits:[{storageKey:"image:portrait",sha256:"a".repeat(64),primary:true,confirmation:"locked"}],visualAnalysis:"unknown"} };
    const op=pipeline.sharedExtractionOp("drama","episode", {kind:"character",name:"管家",appearance:"错误的红衣",voice:"低沉声线",
        sharedAssetId:"canonical-id",identityEvidence:"同一人"},[candidate]);
    assert.equal(op.assetPlan.id,"canonical-id");
    assert.equal(op.registryEntity.description,candidate.description);
    assert.equal(op.registryEntity.voice_description,"低沉声线");
    assert.match(op.assetCard.prompt,/已确认的定妆参考图/);
    assert.doesNotMatch(op.assetCard.prompt,/蓝衣|红衣/);
    const pending=pipeline.sharedExtractionOp("drama","episode", {kind:"character",name:"管家",appearance:"新外貌",
        sharedAssetId:"canonical-id",identityEvidence:"同一人"},[{...candidate,description:"",portraitAuthority:{status:"unconfirmed",portraits:[],visualAnalysis:"unknown"}}]);
    assert.equal(pending.assetCard.prompt,"新外貌");
});

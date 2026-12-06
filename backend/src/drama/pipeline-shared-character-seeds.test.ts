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

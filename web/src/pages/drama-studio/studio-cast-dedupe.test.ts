import assert from "node:assert/strict";
import test from "node:test";
import { dedupeCastEntries, type CastEntry } from "./studio-cast-dedupe";

/**
 * 真实数据形态：取自 runtime.sqlite 中 drama `VamH8sPw4qM_1H3Y0zWVb` 的共享资产画布
 * `production-shared-assets-3a3b9f3351ad81275c4dc682` 与分集资产条目。
 * 关键事实（不要凭想象补别名）：
 *   - 蟒妻  `entity-character-mc0f4a`，characterAliases 里已含「巨蟒」；
 *   - 崇良  `entity-character-16pxnor`；
 *   - 素衣女子 `asset-character-1nybjk6`（entity-character-1egt4u1），别名表为空；
 *   - 巨蟒  `asset-character-1mmp7x`（entity-character-1b8bqu6），别名表为空；
 *   - 县令  `asset-character-zb9wad`。
 */
function entry(patch: Partial<CastEntry> & Pick<CastEntry, "name" | "assetId" | "scope">): CastEntry {
    return {
        key: `${patch.scope}:${patch.assetId}`, id: patch.assetId, kind: "角色", role: "",
        description: "", appearance: "", voice: "", coverUrl: "", episodeId: "", revision: 0,
        entity: "character", entityId: patch.assetId, entityRefId: "", locked: false,
        genStatus: "ready", thumb: `url:${patch.name}`, prompt: "", aliasNames: [],
        imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: "", scheme: "四格资产板" as never,
        voiceAssetId: "", voiceStorageKey: "", voiceUrl: "", libraryAssetId: "",
        referenceStorageKey: "", canonicalName: "", lookOf: "", lookThumbs: [], images: [],
        ...patch,
    };
}

function realSharedNodes(): CastEntry[] {
    return [
        entry({ name: "崇良", assetId: "entity-character-16pxnor", entityRefId: "entity-character-16pxnor", scope: "shared" }),
        entry({
            name: "蟒妻", assetId: "entity-character-mc0f4a", entityRefId: "entity-character-mc0f4a", scope: "shared",
            aliasNames: ["奇女子", "妻", "妻子", "巨蟒", "女子", "女贼", "二害之一", "朴素端庄的女子"],
        }),
        entry({ name: "县令", assetId: "asset-character-zb9wad", scope: "shared" }),
        entry({ name: "素衣女子", assetId: "asset-character-1nybjk6", scope: "shared", id: "shared-import-character-1nybjk6-character" }),
        entry({ name: "巨蟒", assetId: "asset-character-1mmp7x", scope: "shared", id: "shared-import-character-1mmp7x-character" }),
    ];
}

test("真实数据：蟒妻别名表含「巨蟒」，共享巨蟒卡并入蟒妻（带 -设定V2 尾缀同样命中）", () => {
    const input = [
        ...realSharedNodes(),
        // 分集条目：同一资产的资产名带版本尾缀
        entry({ name: "巨蟒-设定V2", assetId: "asset-character-1mmp7x", entityRefId: "entity-character-1b8bqu6", scope: "episode", episodeId: "ep3" }),
        entry({ name: "崇良-定妆", assetId: "asset-character-526xuk", entityRefId: "entity-character-16pxnor", scope: "episode", episodeId: "ep1" }),
    ];
    const out = dedupeCastEntries(input);
    const names = out.map(e => e.name);
    console.log("CASE_A", JSON.stringify(names));
    assert.deepEqual(names.sort(), ["县令", "崇良", "素衣女子", "蟒妻"].sort(), "5 张卡按现有数据只能归并到 4 张：巨蟒 是蟒妻的别名");
    const snakeWife = out.find(e => e.name === "蟒妻")!;
    assert.ok(snakeWife.lookThumbs.some(t => t.url.includes("巨蟒")) || snakeWife.images.some(u => u.includes("巨蟒")), "巨蟒 的造型图要并入蟒妻主卡");
    assert.ok(!names.includes("巨蟒-设定V2"));
    assert.ok(!names.includes("崇良-定妆"));
});

test("声明别名后（蟒妻 别名 += 素衣女子）素衣女子并入蟒妻，5 张卡变 3 张", () => {
    const input = realSharedNodes();
    const snakeWife = input.find(e => e.name === "蟒妻")!;
    // 用户在「别名与称呼」里声明同一人：别名写入共享节点 characterAliases
    snakeWife.aliasNames = [...snakeWife.aliasNames, "素衣女子", "红衣女子"];
    const out = dedupeCastEntries(input);
    const names = out.map(e => e.name);
    console.log("CASE_B", JSON.stringify(names));
    assert.deepEqual(names.sort(), ["县令", "崇良", "蟒妻"].sort(), "声明别名后应只剩 3 张角色卡");
    const merged = out.find(e => e.name === "蟒妻")!;
    assert.ok(merged.images.some(u => u.includes("素衣女子")) || merged.coverUrl.includes("素衣女子") || merged.lookThumbs.some(t => t.url.includes("素衣女子")), "素衣女子 的造型图并入蟒妻主卡");
});

test("分集条目别名指向共享主卡时，分集自身的独立 assetId 不能压过权威别名", () => {
    const out = dedupeCastEntries([
        ...realSharedNodes(),
        entry({ name: "红色衣衫女子", assetId: "asset-character-1nybjk6", entityRefId: "entity-character-1egt4u1", scope: "episode", episodeId: "ep2",
            aliasNames: ["蟒妻", "素衣女子"] }),
    ]);
    const names = out.map(e => e.name);
    console.log("CASE_C", JSON.stringify(names));
    // 分集条目声明「蟒妻/素衣女子」后，共享画布里的素衣女子卡也一并归入蟒妻。
    assert.deepEqual(names.sort(), ["县令", "崇良", "蟒妻"].sort());
    assert.ok(!names.some(n => /红色衣衫女子|素衣女子/.test(n)), "分集改名条目按别名归到同一张卡");
});

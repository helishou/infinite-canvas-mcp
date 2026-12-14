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

test("造型横条不重复：characterPrimaryIndex=1 时基础造型=真龙，横条里不能再有一张真龙", () => {
    const sharedId = "SHARED_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-MULI";
    const entityRef = "CHAR_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-MULI";
    const human = "image:4d78fc18-bb2f-4f40-9be5-4f357c4cfe26";
    const dragon = "image:8afb4aa6-10d5-457e-bfc2-017477f23530";
    const out = dedupeCastEntries([
        // 分集条目 thumb 取 characterImages[0]=人形；与共享条目按 assetId 归并
        entry({ name: "慕璃", assetId: sharedId, entityRefId: entityRef, scope: "episode", episodeId: "ep4",
            thumb: `url:${human}`, lookThumbs: [], images: [`url:${human}`] }),
        // 共享条目 characterPrimaryIndex=1 → 基础造型=真龙；lookThumbs 仍按原顺序 [人形, 真龙]
        entry({ name: "慕璃", assetId: sharedId, entityRefId: entityRef, scope: "shared",
            thumb: `url:${dragon}`,
            lookThumbs: [
                { lookId: "", storageKey: human, url: `url:${human}`, name: "慕璃" },
                { lookId: "", storageKey: dragon, url: `url:${dragon}`, name: "真龙形态" },
            ],
            images: [`url:${dragon}`, `url:${human}`] }),
    ]);
    const muli = out.find(e => e.name === "慕璃")!;
    const stripBar = [muli.thumb, ...muli.lookThumbs.map(t => t.url)];
    assert.equal(stripBar.length, new Set(stripBar).size, "基础造型 + 造型横条里不能有重复的图");
    assert.ok(!muli.lookThumbs.some(t => t.storageKey === dragon), "真龙已是基础造型，不该在横条里再出现");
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

test("制作稿残留的封面不当额外造型：慕璃卡片与共享画布同为 2 张（基础 + 1 个额外造型）", () => {
    const sharedId = "SHARED_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-MULI";
    const human = "image:4d78fc18-bb2f-4f40-9be5-4f357c4cfe26";
    const dragon = "image:8afb4aa6-10d5-457e-bfc2-017477f23530";
    // ep1 制作稿 assets[AST-CHAR-MULI].storageKey 记的是一张裁剪拼图，角色节点上并没有它。
    const residue = "image:5c036721-f169-4663-b668-48e1b1329c46";
    const out = dedupeCastEntries([
        entry({
            name: "慕璃", assetId: sharedId, entityRefId: sharedId, scope: "shared", thumb: `url:${human}`,
            lookThumbs: [
                { lookId: "", storageKey: human, url: `url:${human}`, name: "默认" },
                { lookId: "", storageKey: dragon, url: `url:${dragon}`, name: "真龙形态" },
            ],
        }),
        entry({
            name: "慕璃", assetId: sharedId, entityRefId: sharedId, scope: "episode", episodeId: "ep1",
            thumb: `url:${residue}`,
            lookThumbs: [
                { lookId: "", storageKey: human, url: `url:${human}`, name: "默认" },
                { lookId: "", storageKey: dragon, url: `url:${dragon}`, name: "真龙形态" },
            ],
        }),
    ]);
    const muli = out.find(e => e.name === "慕璃")!;
    const tiles = [muli.thumb, ...muli.lookThumbs.map(t => t.url)];
    assert.equal(tiles.length, 2, "基础造型 + 额外造型 = 画布上的 2 张");
    assert.ok(!tiles.some(u => u.includes(residue)), "制作稿残留不能冒充造型图");
    assert.deepEqual(muli.lookThumbs.map(t => t.storageKey), [dragon], "本体之外只剩真龙形态");
});

test("角色节点还没有造型时，封面仍作为唯一一张兜底，不被剥掉", () => {
    const out = dedupeCastEntries([
        entry({ name: "赵村长", assetId: "EP2-AST-CHAR-ZHAO", scope: "episode", episodeId: "ep2", thumb: "url:zhao", lookThumbs: [] }),
    ]);
    const zhao = out.find(e => e.name === "赵村长")!;
    assert.deepEqual(zhao.lookThumbs.map(t => t.url), [], "唯一一张图就是基础造型，不重复出现在横条");
    assert.equal(zhao.thumb, "url:zhao", "封面保留");
});

test("「慕璃·人首龙身」是慕璃的形态分支，不再单独占一张角色卡（制作台 5 张卡 → 4 张）", () => {
    const sharedId = "SHARED_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-MULI";
    const entityRef = "CHAR_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-MULI";
    const out = dedupeCastEntries([
        entry({
            name: "慕璃", assetId: sharedId, entityRefId: entityRef, scope: "shared", thumb: "url:muli",
            lookThumbs: [
                { lookId: "", storageKey: "image:human", url: "url:human", name: "默认" },
                { lookId: "", storageKey: "image:dragon", url: "url:dragon", name: "真龙形态" },
            ],
        }),
        entry({ name: "陆沉", assetId: "CHAR_production-shared-assets-fe5ca0b89f2193de9530bce2_library-AST-CHAR-LUCHEN", scope: "shared", thumb: "url:luchen" }),
        entry({ name: "万妖图", assetId: "CHAR_production-shared-assets-fe5ca0b89f2193de9530bce2_image-1793073678286-ixpyw", scope: "shared", thumb: "url:wanyao" }),
        entry({ name: "赵村长", assetId: "EP2-AST-CHAR-ZHAO", scope: "episode", episodeId: "ep2", thumb: "url:zhao" }),
        // ep4 制作稿把恶龙形态注册成了 character_registry 里的独立角色，0 图
        entry({ name: "慕璃·人首龙身", assetId: "AST-CHAR-MULI-DRAGONFORM", entityRefId: "AST-CHAR-MULI-DRAGONFORM", scope: "episode", episodeId: "ep4", thumb: "", lookThumbs: [] }),
    ]);
    const names = out.map(e => e.name);
    assert.equal(names.length, 4, `角色卡只留 4 张：${JSON.stringify(names)}`);
    assert.ok(!names.includes("慕璃·人首龙身"), "形态分支不能独立成卡");
    assert.ok(names.includes("慕璃"), "形态仍归慕璃主卡");
});

test("形态切分只认 · 分隔符：县令-反面 仍是独立角色，不被并进县令", () => {
    const out = dedupeCastEntries([
        entry({ name: "县令", assetId: "asset-character-zb9wad", scope: "shared", thumb: "url:xian" }),
        entry({ name: "县令-反面", assetId: "asset-character-xian-evil", scope: "episode", episodeId: "ep3", thumb: "url:evil" }),
    ]);
    assert.deepEqual(out.map(e => e.name).sort(), ["县令", "县令-反面"].sort());
});

test("场景的 · 是并列修饰，不按形态切段：古床内室 · 夜景 不被并进 古床内室 · 动画背景", () => {
    const out = dedupeCastEntries([
        entry({ name: "古床内室 · 动画背景", assetId: "AST-SCENE-ROOM", kind: "场景", scope: "shared", thumb: "url:room" }),
        entry({ name: "古床内室 · 夜景", assetId: "EP4-ROOM-NIGHT", kind: "场景", scope: "episode", episodeId: "ep4", thumb: "url:room-night" }),
    ]);
    assert.deepEqual(out.map(e => e.name).sort(), ["古床内室 · 夜景", "古床内室 · 动画背景"].sort(), "两个场景各自成卡");
    assert.equal(out.find(e => e.name === "古床内室 · 夜景")!.assetId, "EP4-ROOM-NIGHT", "分集场景 ID 不被并到共享场景");
});

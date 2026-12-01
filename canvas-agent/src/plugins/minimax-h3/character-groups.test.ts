import test from "node:test";
import assert from "node:assert/strict";

import { buildCharacterGroupFromExistingNode, buildLookReplacementRefs } from "./character-groups.js";

const node = {
    id: "character-1",
    type: "character",
    title: "沈昭宁",
    metadata: {
        characterName: "沈昭宁",
        characterAssetId: "asset-1",
        characterImages: [
            { url: "https://media.test/shen-zhao-1.png", storageKey: "image:shen-zhao-1", outfit: "三年前·退婚" },
            { url: "https://media.test/shen-zhao-2.png", storageKey: "image:shen-zhao-2", outfit: "婚后·常服" },
            { url: "https://media.test/shen-zhao-3.png", storageKey: "image:shen-zhao-3", outfit: "夜行·斗篷" },
        ],
        characterVoiceUrl: "https://media.test/shen-zhao.wav",
        characterVoiceName: "心声1",
    },
};

test("从现有角色节点读取完整目录，只按 selected key 启用一套", () => {
    const result = buildCharacterGroupFromExistingNode(node, {
        selectedOutfitStorageKeys: ["image:shen-zhao-1"],
        voiceEnabled: false,
    });

    assert.equal(result.group.characterNodeId, "character-1");
    assert.equal(result.group.characterAssetId, "asset-1");
    assert.equal(result.group.outfits.length, 3);
    assert.deepEqual(result.group.outfits.filter((outfit) => outfit.enabled).map((outfit) => outfit.storageKey), ["image:shen-zhao-1"]);
    assert.equal(result.refs.length, 1);
    assert.equal(result.refs[0].sourceNodeId, "character-1");
    assert.equal(result.refs[0].role, "character_turnaround");
    assert.equal(result.refs[0].groupId, result.group.id);
    assert.equal(result.refs[0].outfitId, result.group.outfits[0].id);
    assert.equal(result.ops.some((op) => op.type === "add_node"), false);

    const updated = buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: ["image:shen-zhao-2"], existingGroup: result.group });
    assert.equal(updated.group.id, result.group.id);
    assert.deepEqual(updated.group.outfits.map((outfit) => outfit.id), result.group.outfits.map((outfit) => outfit.id));
    assert.deepEqual(updated.group.outfits.filter((outfit) => outfit.enabled).map((outfit) => outfit.storageKey), ["image:shen-zhao-2"]);
});

test("未知角色节点、非 character 节点和未知服装选择都拒绝", () => {
    assert.throws(() => buildCharacterGroupFromExistingNode({}, { selectedOutfitStorageKeys: ["image:shen-zhao-1"] }), /character 节点/);
    assert.throws(() => buildCharacterGroupFromExistingNode({ ...node, type: "image" }, { selectedOutfitStorageKeys: ["image:shen-zhao-1"] }), /character 节点/);
    assert.throws(() => buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: ["image:not-from-source"] }), /不属于源角色节点/);
    assert.throws(() => buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: [] }), /至少选择一套/);
});

test("角色绑定在写入前指出缺失的正式资产和服装媒体", () => {
    const selectedOutfitStorageKeys = ["image:shen-zhao-1"];
    assert.throws(() => buildCharacterGroupFromExistingNode({ ...node, metadata: { ...node.metadata, characterAssetId: "" } }, { selectedOutfitStorageKeys }), /缺少正式 characterAssetId.*assets_upsert_batch/);
    assert.throws(() => buildCharacterGroupFromExistingNode({ ...node, metadata: { ...node.metadata, characterImages: [{ outfit: "空目录项" }] } }, { selectedOutfitStorageKeys }), /characterImages\[0\].*storageKey\/url/);
});

test("造型替换复用原 Picture 槽位编号与 binding id，保持提示词正文编号不变", () => {
    const built = buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: ["image:shen-zhao-2"], voiceEnabled: false });
    const slot = { id: "binding-old-2", assetId: "old-asset", label: "<Picture 2>", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image" } as const;
    const refs = buildLookReplacementRefs(built, slot);
    assert.equal(refs.length, 1, "只启用一套造型：一个参考绑定，不再多出 Picture");
    const look = refs[0];
    assert.equal(look.id, "binding-old-2", "复用原 binding id");
    assert.equal(look.label, "<Picture 2>", "复用原 Picture 编号，提示词正文无需改动");
    assert.equal(look.storageKey, "image:shen-zhao-2", "指向选定的造型图");
    assert.equal(look.groupId, built.group.id);
    assert.equal(look.outfitId, built.group.outfits.find((o) => o.enabled)?.id);
    assert.equal(built.group.outfits.filter((o) => o.enabled).length, 1, "目录中只有一套启用");
});

test("造型替换保留声线绑定，且无 Picture 标签时沿用造型名", () => {
    const built = buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: ["image:shen-zhao-1"], voiceEnabled: true });
    const slot = { id: "binding-old", assetId: "old-asset", label: "角色名", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image" } as const;
    const refs = buildLookReplacementRefs(built, slot);
    assert.equal(refs.length, 2, "一套造型 + 一条声线");
    assert.equal(refs[0].label.includes("三年前"), true, "非 Picture 标签沿用造型名");
    assert.equal(refs[1].role, "character_voice");
});

test("造型替换要求至少选一套服装", () => {
    const built = buildCharacterGroupFromExistingNode(node, { selectedOutfitStorageKeys: ["image:shen-zhao-1"], voiceEnabled: false });
    const noLook = { ...built, refs: built.refs.map((ref) => ({ ...ref, enabled: false })) };
    const slot = { id: "binding-old", assetId: "old-asset", label: "<Picture 1>", role: "character_identity", tags: [], enabled: true, usage: "reference" } as const;
    assert.throws(() => buildLookReplacementRefs(noLook, slot), /至少选择一套服装/);
});

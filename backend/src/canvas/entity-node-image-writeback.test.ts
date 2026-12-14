import assert from "node:assert/strict";
import test from "node:test";

import { entityNodeImageUpdates } from "./image-result-slots.js";

const project = (node: Record<string, unknown>) => ({ id: "p", nodes: [node], connections: [] }) as any;
const output = (suffix: string) => ({ url: `/media/${suffix}`, storageKey: `image:${suffix}`, width: 1024, height: 768, bytes: 100, mimeType: "image/png" });

test("场景节点生成结果替换 sceneImage 与顶层媒体字段", () => {
    const ops = entityNodeImageUpdates(project({ id: "s", type: "scene", title: "山洞",
        metadata: { sceneName: "山洞", sceneImage: { storageKey: "image:old", url: "/media/old" } } }), "s", [output("new")]);
    assert.equal(ops.length, 1);
    const metadata = (ops[0] as any).metadata;
    assert.equal(metadata.sceneImage.storageKey, "image:new");
    assert.equal(metadata.sceneImage.name, "山洞");
    assert.equal(metadata.storageKey, "image:new");
    assert.equal(metadata.content, "/media/new");
});

test("道具节点生成结果替换 propImage", () => {
    const ops = entityNodeImageUpdates(project({ id: "p1", type: "prop", title: "铁剑",
        metadata: { propName: "铁剑" } }), "p1", [output("sword")]);
    assert.equal((ops[0] as any).metadata.propImage.storageKey, "image:sword");
});

test("角色节点按 characterGenerationTargetIndex 替换指定造型，其他造型不动", () => {
    const existing = [
        { url: "/media/a", storageKey: "image:a", name: "常服", outfit: "常服" },
        { url: "/media/b", storageKey: "image:b", name: "嫁衣", outfit: "嫁衣" },
    ];
    const ops = entityNodeImageUpdates(project({ id: "c", type: "character", title: "红衣",
        metadata: { characterName: "红衣", characterImages: existing, characterPrimaryIndex: 0, characterGenerationTargetIndex: 1 } }),
        "c", [output("wedding")]);
    const images = (ops[0] as any).metadata.characterImages;
    assert.equal(images.length, 2, "不得新增或删除造型槽");
    assert.equal(images[0].storageKey, "image:a", "未选中的造型保持原样");
    assert.equal(images[1].storageKey, "image:wedding", "选中的造型被替换");
    assert.equal(images[1].outfit, "嫁衣", "替换保留造型名");
});

test("角色节点没有写入目标下标时回退主图下标", () => {
    const existing = [{ url: "/media/a", storageKey: "image:a", name: "A" }, { url: "/media/b", storageKey: "image:b", name: "B" }];
    const ops = entityNodeImageUpdates(project({ id: "c2", type: "character", title: "X",
        metadata: { characterImages: existing, characterPrimaryIndex: 1 } }), "c2", [output("z")]);
    assert.equal((ops[0] as any).metadata.characterImages[1].storageKey, "image:z");
});

test("角色节点没有任何造型时把结果补成首张", () => {
    const ops = entityNodeImageUpdates(project({ id: "c3", type: "character", title: "新人", metadata: { characterName: "新人" } }), "c3", [output("first")]);
    const metadata = (ops[0] as any).metadata;
    assert.equal(metadata.characterImages.length, 1);
    assert.equal(metadata.characterImages[0].storageKey, "image:first");
});

test("非实体节点与无媒体结果不产生写回操作", () => {
    assert.deepEqual(entityNodeImageUpdates(project({ id: "i", type: "image", metadata: {} }), "i", [output("x")]), []);
    assert.deepEqual(entityNodeImageUpdates(project({ id: "s", type: "scene", metadata: {} }), "s", []), []);
    assert.deepEqual(entityNodeImageUpdates(project({ id: "missing", type: "scene", metadata: {} }), "other", [output("x")]), []);
});

test("角色节点点「+」新增空槽后，生成结果填充该槽而不覆盖既有造型", () => {
    // 前端 addCharacterOutfitSlot 追加的空槽：只有占位 id，没有 url/storageKey。
    const existing = [
        { url: "/media/a", storageKey: "image:a", name: "常服", outfit: "常服" },
        { id: "pending-outfit-1", name: "战袍", outfit: "战袍", role: "character_turnaround" },
    ];
    const ops = entityNodeImageUpdates(project({ id: "c4", type: "character", title: "慕璃",
        metadata: { characterName: "慕璃", characterImages: existing, characterPrimaryIndex: 0, characterGenerationTargetIndex: 1 } }),
        "c4", [output("armor")]);
    const metadata = (ops[0] as any).metadata;
    const images = metadata.characterImages;
    assert.equal(images.length, 2, "新增造型不改变槽位数");
    assert.equal(images[0].storageKey, "image:a", "已有造型不被覆盖");
    assert.equal(images[1].storageKey, "image:armor", "空槽被填成新造型");
    assert.equal(images[1].outfit, "战袍", "保留空槽预设的造型名");
    assert.equal(metadata.characterGenerationTargetIndex, 1, "生成目标仍指向新造型");
});

test("目标下标越过末尾时追加新造型，不覆盖最后一张", () => {
    const existing = [{ url: "/media/a", storageKey: "image:a", name: "常服", outfit: "常服" }];
    const ops = entityNodeImageUpdates(project({ id: "c5", type: "character", title: "陆沉",
        metadata: { characterName: "陆沉", characterImages: existing, characterPrimaryIndex: 0, characterGenerationTargetIndex: 1 } }),
        "c5", [output("second")]);
    const metadata = (ops[0] as any).metadata;
    assert.equal(metadata.characterImages.length, 2, "追加而不是覆盖");
    assert.equal(metadata.characterImages[0].storageKey, "image:a", "原造型保持");
    assert.equal(metadata.characterImages[1].storageKey, "image:second", "末尾追加新造型");
    assert.equal(metadata.characterGenerationTargetIndex, 1);
});

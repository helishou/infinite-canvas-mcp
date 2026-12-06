import assert from "node:assert/strict";
import test from "node:test";
import { findCharacterDuplicates, findSharedCharacterByName } from "./studio-character-duplicates";

const member = (episodeId: string, episodeNo: number, entityId: string, name: string, aliases: string[] = []) =>
    ({ episodeId, episodeNo, entityId, name, aliases });

test("同一人物按集建档且未声明别名时给出疑似重复组，主卡取共享画布", () => {
    const groups = findCharacterDuplicates(
        [
            { episodeId: "ep3", episodeNo: 3, characters: [member("ep3", 3, "entity-character-1b8bqu6", "巨蟒")] },
            { episodeId: "ep1", episodeNo: 1, characters: [member("ep1", 1, "entity-character-mengqi-ep1", "蟒妻")] },
        ],
        [{ nodeId: "shared-mengqi", name: "蟒妻", aliases: ["巨蟒", "蛇妻"] }],
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].canonical, "蟒妻");
    assert.deepEqual(groups[0].members.map(m => m.name), ["蟒妻", "巨蟒"]);
});

test("已经声明过别名的组不再报告（用户意图已表达）", () => {
    const groups = findCharacterDuplicates(
        [
            { episodeId: "ep3", episodeNo: 3, characters: [member("ep3", 3, "entity-character-1b8bqu6", "巨蟒", ["蟒妻"])] },
            { episodeId: "ep5", episodeNo: 5, characters: [member("ep5", 5, "entity-character-1egt4u1", "红衣女子", ["蟒妻", "蛇妻"])] },
        ],
        [{ nodeId: "shared-mengqi", name: "蟒妻", aliases: ["巨蟒", "蛇妻"] }],
    );
    assert.deepEqual(groups, []);
});

test("不同人物（名字无交集）不会被误报", () => {
    const groups = findCharacterDuplicates([
        { episodeId: "ep1", episodeNo: 1, characters: [member("ep1", 1, "c1", "崇良"), member("ep1", 1, "c2", "县令")] },
        { episodeId: "ep2", episodeNo: 2, characters: [member("ep2", 2, "c3", "蟒妻")] },
    ], []);
    assert.deepEqual(groups, []);
});

test("表单尾缀（设定/定妆/v2）会被归到同一身份", () => {
    const groups = findCharacterDuplicates(
        [
            { episodeId: "ep1", episodeNo: 1, characters: [member("ep1", 1, "c1", "蟒妻")] },
            { episodeId: "ep2", episodeNo: 2, characters: [member("ep2", 2, "c2", "蟒妻-定妆v2")] },
        ],
        [],
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].members.length, 2);
});

test("共享画布命中同一人物时给出关联目标（新增设定不再建第二份档案）", () => {
    const shared = [{ nodeId: "shared-mangqi", name: "蟒妻", aliases: ["巨蟒"] }];
    assert.equal(findSharedCharacterByName(shared, "巨蟒")?.nodeId, "shared-mangqi", "别名命中");
    assert.equal(findSharedCharacterByName(shared, "蟒妻-定妆v2")?.nodeId, "shared-mangqi", "表单尾缀命中");
    assert.equal(findSharedCharacterByName(shared, "县令"), undefined, "不同人物不误判");
});
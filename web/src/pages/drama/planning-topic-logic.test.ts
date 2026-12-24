import assert from "node:assert/strict";
import test from "node:test";
import { dramaProductionPlanSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { topicFromLegacy, toggleThemes, toggleValue } from "./planning-topic-logic";

const emptyPlan = dramaProductionPlanSchema.parse({});

test("题材最多两个，再点第三个顶掉最早的，重复点取消", () => {
    assert.deepEqual(toggleThemes([], "甜宠"), ["甜宠"]);
    assert.deepEqual(toggleThemes(["甜宠", "复仇"], "穿越"), ["复仇", "穿越"]);
    assert.deepEqual(toggleThemes(["甜宠", "复仇"], "甜宠"), ["复仇"]);
});

test("多选字段是开关语义", () => {
    assert.deepEqual(toggleValue(["甜", "虐"], "爽"), ["甜", "虐", "爽"]);
    assert.deepEqual(toggleValue(["甜", "虐"], "甜"), ["虐"]);
});

test("老数据里的题材文字会变成第一个选项，不丢内容", () => {
    const legacy = { ...emptyPlan.topic, theme: "古装言情", audience: "女性" };
    const next = topicFromLegacy(legacy);
    assert.deepEqual(next.themes, ["古装言情"]);
    assert.equal(next.gender, "女性");
});

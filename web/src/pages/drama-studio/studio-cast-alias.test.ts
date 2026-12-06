import assert from "node:assert/strict";
import test from "node:test";
import { parseCastExtra, readCastAliases } from "./studio-cast-alias";

test("identity 是对象或 JSON 字符串都要能读到别名（红衣女子=蟒妻 实测形态）", () => {
    const objectForm = { aliasNames: ["蟒妻", "蛇妻"], aliases: ["红衣"] };
    assert.deepEqual(parseCastExtra(objectForm), objectForm);
    assert.deepEqual(parseCastExtra(JSON.stringify(objectForm)), objectForm);
    assert.deepEqual(parseCastExtra("not json"), {});
    assert.deepEqual(parseCastExtra(undefined), {});
});

test("别名读取优先级：identity.aliasNames > identity.aliases > 档案行 aliases > 资产 data.aliases", () => {
    assert.deepEqual(readCastAliases({ aliasNames: ["蟒妻"] }, { aliases: ["行别名"] }, ["数据别名"]), ["蟒妻"]);
    assert.deepEqual(readCastAliases({ aliases: ["蛇妻"] }, { aliases: ["行别名"] }, undefined), ["蛇妻"]);
    assert.deepEqual(readCastAliases({}, { aliases: ["行别名"] }, ["数据别名"]), ["行别名"]);
    assert.deepEqual(readCastAliases(undefined, undefined, ["数据别名"]), ["数据别名"]);
    // 去重与空串过滤
    assert.deepEqual(readCastAliases({ aliasNames: ["蟒妻", "蟒妻", " "] }, undefined, undefined), ["蟒妻"]);
});

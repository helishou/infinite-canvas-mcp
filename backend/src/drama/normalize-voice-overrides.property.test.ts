import assert from "node:assert/strict";
import test from "node:test";
import { normalizeVoiceOverrides } from "./auto-voice.js";

/**
 * 属性测试：把 normalizeVoiceOverrides（段级音色覆写规范化）的不变量固化下来。
 * 该函数决定「本段某角色用哪条声音样本」的用户真值如何被解析——规范化错误会让覆写丢失
 * （音色错用本体）、或把空 storageKey 当成有效指派。用随机构造输入穷举验证。
 */

function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function genInput(r: () => number): Record<string, unknown> {
    const n = Math.floor(r() * 5);
    const input: Record<string, unknown> = {};
    for (let i = 0; i < n; i += 1) {
        const gid = r() < 0.15 ? "" : `group-${i}`; // 偶尔空 groupId（应被丢弃）
        const shape = r();
        if (shape < 0.3) {
            // 字符串形态 → {storageKey: raw}
            input[gid] = r() < 0.2 ? "   " : `sk-${i}-${Math.floor(r() * 100)}`;
        } else if (shape < 0.5) {
            // 空 storageKey 对象（应被丢弃）
            input[gid] = { storageKey: r() < 0.5 ? "" : "   ", url: r() < 0.5 ? `url-${i}` : undefined };
        } else {
            // 完整对象
            input[gid] = {
                storageKey: `  sk-${i}-${Math.floor(r() * 100)}  `, // 带空白，应被 trim
                url: r() < 0.6 ? `url-${i}` : (r() < 0.5 ? "" : undefined),
                name: r() < 0.5 ? `name-${i}` : undefined,
            };
        }
    }
    return input;
}

// 不变量 1：幂等——normalize(normalize(x)) === normalize(x)。
test("PROPERTY: normalizeVoiceOverrides 幂等", () => {
    const r = rng(0x5a3c1e);
    for (let iter = 0; iter < 3000; iter += 1) {
        const input = genInput(r);
        const once = normalizeVoiceOverrides(input);
        const twice = normalizeVoiceOverrides(once);
        assert.deepEqual(twice, once, `幂等失败（iter=${iter}）：${JSON.stringify(once)} vs ${JSON.stringify(twice)}`);
    }
});

// 不变量 2：空 groupId 与空 storageKey 的条目被丢弃。
test("PROPERTY: 空 groupId/storageKey 被丢弃", () => {
    const r = rng(0x9b2f5d);
    for (let iter = 0; iter < 3000; iter += 1) {
        const input = genInput(r);
        const result = normalizeVoiceOverrides(input);
        for (const gid of Object.keys(result)) {
            assert.ok(gid !== "", `结果含空 groupId（iter=${iter}）`);
            assert.ok(String(result[gid].storageKey || "").trim() !== "", `结果含空 storageKey（iter=${iter}, gid=${gid}）`);
        }
    }
});

// 不变量 3：storageKey 被 trim（结果里不留首尾空白）。
test("PROPERTY: storageKey 已 trim", () => {
    const r = rng(0x2e8a4f);
    for (let iter = 0; iter < 3000; iter += 1) {
        const result = normalizeVoiceOverrides(genInput(r));
        for (const v of Object.values(result)) {
            assert.equal(v.storageKey, v.storageKey.trim(), `storageKey 未 trim：${JSON.stringify(v.storageKey)}`);
        }
    }
});

// 不变量 4：非对象值（字符串）被转成 {storageKey: 该字符串}。
test("PROPERTY: 字符串形态转成 storageKey", () => {
    const result = normalizeVoiceOverrides({ g1: "my-sk", g2: 123 as unknown as string });
    assert.equal(result.g1?.storageKey, "my-sk", "字符串应成为 storageKey");
    // 数字 123 → String(123)="123" 非空 → 保留为 storageKey "123"
    assert.equal(result.g2?.storageKey, "123", "数字应转成字符串 storageKey");
});

// 不变量 5：非对象/数组/空输入返回空结果。
test("PROPERTY: 非法输入返回空结果", () => {
    assert.deepEqual(normalizeVoiceOverrides(null), {});
    assert.deepEqual(normalizeVoiceOverrides(undefined), {});
    assert.deepEqual(normalizeVoiceOverrides([1, 2, 3]), {}, "数组应返回空");
    assert.deepEqual(normalizeVoiceOverrides("string"), {});
    assert.deepEqual(normalizeVoiceOverrides(42), {});
});

// 不变量 6：url/name 仅在原值真值时保留（空字符串 url 被丢弃）。
test("PROPERTY: url/name 条件保留", () => {
    const result = normalizeVoiceOverrides({
        g1: { storageKey: "sk1", url: "", name: "" },      // 空 url/name 应被丢弃
        g2: { storageKey: "sk2", url: "u2", name: "n2" },  // 真值 url/name 应保留
    });
    assert.equal("url" in (result.g1 || {}), false, "空 url 应被丢弃");
    assert.equal("name" in (result.g1 || {}), false, "空 name 应被丢弃");
    assert.equal(result.g2?.url, "u2");
    assert.equal(result.g2?.name, "n2");
});
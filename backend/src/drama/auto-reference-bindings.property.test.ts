import assert from "node:assert/strict";
import test from "node:test";
import { mergeAutoReferenceBindings } from "./auto-reference-bindings.js";

/**
 * 属性测试：把参考图自动绑定合并（mergeAutoReferenceBindings）的隐含不变量固化下来。
 *
 * 背景：该函数在画布权威下做「补缺 + 刷新媒体快照」，绝不覆盖用户手选、绝不重排已有顺序。
 * 代码注释记录了一个真实 bug：同一段出现两个 <Picture 3>（道具与角色同号）会让模型指错图
 * （ep2 六段、ep1/ep3 各一段实测出现过）。合并必须保证 Picture 编号唯一。
 *
 * 用确定性伪随机生成器穷举 existing/incoming 组合，验证三条不变量对任意输入成立：
 *   1. existing 的行原序保留在结果前部（补缺不重排已有）；
 *   2. 结果里每个资产（assetId）至多一行（不累积幽灵绑定）；
 *   3. 所有 <Picture N> 标签唯一（杜绝同号指错图）。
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

const bindingKey = (b: Record<string, unknown>) => String(b.assetId || b.id || "").trim();

// 生成一行绑定。assetId 用互不为前缀的唯一编号，避免触发派生 id 前缀等价路径（那是另一条契约）。
function genBinding(r: () => number, i: number, withLabel: boolean) {
    const b: Record<string, unknown> = { assetId: `asset-${i}`, storageKey: `sk-${i}`, url: `url-${i}`, mimeType: "image/png" };
    if (withLabel) {
        // 故意制造重复编号（Picture 1..3），压测标签唯一性不变量
        const n = 1 + Math.floor(r() * 3);
        b.label = `<Picture ${n}>`;
    }
    if (r() < 0.3) b.enabled = r() < 0.5;
    return b;
}

function genList(r: () => number, n: number, withLabel: boolean) {
    return Array.from({ length: n }, (_, i) => genBinding(r, i, withLabel));
}

// 不变量 1：existing 的行原序保留在结果前部（补缺只追加，不重排、不覆盖已有顺序）。
test("PROPERTY: existing 顺序原样保留在结果前部", () => {
    const r = rng(0x4a7c1e);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = genList(r, Math.floor(r() * 6), r() < 0.7);
        const incoming = genList(r, Math.floor(r() * 5), r() < 0.5);
        const result = mergeAutoReferenceBindings(existing, incoming) as Array<Record<string, unknown>>;
        const keptCount = existing.length;
        assert.ok(result.length >= keptCount, `结果不应少于 existing 行数（iter=${iter}）`);
        for (let i = 0; i < keptCount; i += 1) {
            assert.equal(bindingKey(result[i]), bindingKey(existing[i]),
                `第 ${i} 行资产键应保留 existing 原序（iter=${iter}）：${bindingKey(result[i])} != ${bindingKey(existing[i])}`);
        }
    }
});

// 不变量 2：结果里每个资产（assetId）至多一行——补缺不累积幽灵/重复绑定。
test("PROPERTY: 结果资产不重复（无幽灵绑定）", () => {
    const r = rng(0x9b2f5d);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = genList(r, Math.floor(r() * 6), r() < 0.7);
        const incoming = genList(r, Math.floor(r() * 5), r() < 0.5);
        const result = mergeAutoReferenceBindings(existing, incoming) as Array<Record<string, unknown>>;
        const keys = result.map(bindingKey).filter(Boolean);
        const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
        assert.deepEqual(dup, [], `结果出现重复资产键 ${JSON.stringify(dup)}（iter=${iter}）`);
    }
});

// 不变量 3：所有 <Picture N> 标签唯一——杜绝同号指错图（代码注释记录的真实 bug）。
test("PROPERTY: Picture 标签唯一", () => {
    const r = rng(0x2e8a4f);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = genList(r, Math.floor(r() * 6), true); // 必带标签，压测重复编号
        const incoming = genList(r, Math.floor(r() * 5), true);
        const result = mergeAutoReferenceBindings(existing, incoming) as Array<Record<string, unknown>>;
        const labels = result.map(b => String(b.label || "")).filter(l => /^<Picture \d+>$/.test(l));
        const dup = labels.filter((l, i) => labels.indexOf(l) !== i);
        assert.deepEqual(dup, [], `结果出现重复 Picture 标签 ${JSON.stringify(dup)}（iter=${iter}）——模型会指错图`);
    }
});

// 不变量 4（反例对照）：incoming 独有的资产必须被追加进结果（补缺不丢新资产）。
test("PROPERTY: incoming 独有资产被追加（不丢新资产）", () => {
    const r = rng(0x7d1c6b);
    for (let iter = 0; iter < 1500; iter += 1) {
        const existing = genList(r, Math.floor(r() * 4), false);
        const existingKeys = new Set(existing.map(bindingKey));
        // incoming 用全新编号，确保不与 existing 重叠
        const incoming = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => genBinding(r, 100 + i, false));
        const result = mergeAutoReferenceBindings(existing, incoming) as Array<Record<string, unknown>>;
        const resultKeys = new Set(result.map(bindingKey));
        for (const inc of incoming) {
            const k = bindingKey(inc);
            if (!existingKeys.has(k)) {
                assert.ok(resultKeys.has(k), `incoming 独有资产 ${k} 未进入结果（iter=${iter}）`);
            }
        }
    }
});
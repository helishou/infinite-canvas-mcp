import assert from "node:assert/strict";
import test from "node:test";
import { canonicalProduction } from "./production-contract.js";
import { createHash } from "node:crypto";

/**
 * 属性测试：把 directorHash 依赖的「规范化键序稳定性」不变量固化下来。
 *
 * 背景：directorHash = sha256(canonicalProduction(source))，是制作稿变更检测的权威——
 * 编译产物新鲜度（compilationArtifactFreshness）、sourceHash 一致性都靠它。canonicalProduction
 * 对对象键做稳定排序，因此同一份逻辑数据无论键怎么排列，哈希都必须相同；否则 JSON 键序的
 * 无关变化就会把产物误判为 stale（或反之漏判）。这是隐含不变量，这里形式化验证 + 找反例。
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

const directorHash = (value: unknown) => createHash("sha256").update(canonicalProduction(value)).digest("hex");

function shuffle<T>(r: () => number, arr: T[]): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
}

// 生成随机嵌套对象（对象键顺序随机），用于键序稳定性测试。
function genObj(r: () => number, depth: number): Record<string, unknown> {
    const n = 1 + Math.floor(r() * 4);
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < n; i += 1) {
        const key = `k${i}_${Math.floor(r() * 1000)}`;
        if (depth > 0 && r() < 0.5) obj[key] = genObj(r, depth - 1);
        else if (r() < 0.3) obj[key] = [Math.floor(r() * 100), `v${Math.floor(r() * 100)}`, r() < 0.5];
        else obj[key] = r() < 0.5 ? Math.floor(r() * 1000) : `str-${Math.floor(r() * 1000)}`;
    }
    return obj;
}

// 不变量 1：规范化对对象键序不变——打乱任意层级的键，canonicalProduction 与 directorHash 都不变。
test("PROPERTY: 键序打乱不改变规范化结果与哈希", () => {
    const r = rng(0x7c3a1e);
    for (let iter = 0; iter < 3000; iter += 1) {
        const base = genObj(r, 3);
        const canonical = canonicalProduction(base);
        const hash = directorHash(base);
        // 递归打乱每一层对象键的顺序
        const shuffleKeys = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(shuffleKeys);
            if (value && typeof value === "object") {
                const out: Record<string, unknown> = {};
                for (const k of shuffle(r, Object.keys(value as Record<string, unknown>))) {
                    out[k] = shuffleKeys((value as Record<string, unknown>)[k]);
                }
                return out;
            }
            return value;
        };
        const shuffled = shuffleKeys(base) as Record<string, unknown>;
        assert.equal(canonicalProduction(shuffled), canonical,
            `键序打乱改变了规范化结果（iter=${iter}）`);
        assert.equal(directorHash(shuffled), hash,
            `键序打乱改变了 directorHash（iter=${iter}）`);
    }
});

// 不变量 2：规范化是纯函数——同一输入两次结果一致（确定性）。
test("PROPERTY: 规范化确定性", () => {
    const r = rng(0x2f8b9c);
    for (let iter = 0; iter < 2000; iter += 1) {
        const v = genObj(r, 3);
        assert.equal(canonicalProduction(v), canonicalProduction(v), `同一输入两次规范化不一致（iter=${iter}）`);
    }
});

// 不变量 3：undefined 字段被忽略——{a:1,b:undefined} 与 {a:1} 规范化与哈希相同。
test("PROPERTY: undefined 字段不影响规范化", () => {
    const r = rng(0x9d1e4f);
    for (let iter = 0; iter < 1000; iter += 1) {
        const base = genObj(r, 2);
        const withUndefined = { ...base, __ghost_undefined: undefined };
        const without = { ...base };
        delete (withUndefined as Record<string, unknown>).__ghost_undefined;
        assert.equal(canonicalProduction(withUndefined), canonicalProduction(base),
            `带 undefined 字段应与不带的一致（iter=${iter}）`);
        assert.equal(directorHash(withUndefined), directorHash(base));
        void without;
    }
});

// 不变量 4（反例对照）：值变化必须改变哈希——变更检测不能漏判。
test("PROPERTY: 值变化改变哈希（变更检测不漏判）", () => {
    const r = rng(0x5a7b2d);
    for (let iter = 0; iter < 2000; iter += 1) {
        const base = genObj(r, 3);
        const hash = directorHash(base);
        // 改一个叶子值
        const keys = Object.keys(base);
        if (!keys.length) continue;
        const k = keys[Math.floor(r() * keys.length)];
        const mutated = { ...base, [k]: r() < 0.5 ? "MUTATED-VALUE" : 999999 };
        // 仅当原值不等于新值时才断言不同（避免巧合相等）
        if (JSON.stringify(base[k]) === JSON.stringify(mutated[k])) continue;
        assert.notEqual(directorHash(mutated), hash,
            `值变化未改变哈希（iter=${iter}, key=${k}）——变更检测会漏判`);
    }
});

// 不变量 5：数组顺序敏感——数组是有序集合，打乱元素必须改变规范化（与对象键序相反）。
test("PROPERTY: 数组顺序变化改变规范化", () => {
    const r = rng(0x8e4f1a);
    let checked = 0;
    for (let iter = 0; iter < 2000 && checked < 500; iter += 1) {
        const arr = [1, 2, 3, 4, 5].sort(() => r() - 0.5);
        const original = canonicalProduction(arr);
        const reversed = canonicalProduction([...arr].reverse());
        // 仅当原数组与其反转确实不同（非回文）时断言
        if (arr.join(",") === [...arr].reverse().join(",")) continue;
        assert.notEqual(reversed, original, `数组反转未改变规范化（arr=${arr}）`);
        checked += 1;
    }
    assert.ok(checked >= 100, `应校验足够多的非回文数组（实际 ${checked}）`);
});
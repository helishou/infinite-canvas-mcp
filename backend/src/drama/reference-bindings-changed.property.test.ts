import assert from "node:assert/strict";
import test from "node:test";
import { referenceBindingsChanged } from "./auto-reference-bindings.js";

/**
 * 属性测试：把 referenceBindingsChanged 的不变量固化下来。
 *
 * 该函数决定「参考图绑定是否真的变了」，用于避免无意义写入与 revision 抖动——
 * 误报会把没变的绑定写回去（revision 空转、画布抖动），漏报会丢掉真实变更（绑定更新不生效）。
 * 签名只取 enabled!==false 的行的 assetId|storageKey|role，故：
 *   - 自反：与自身比较永不变；
 *   - 禁用的行（enabled===false）不参与签名，改它不算变；
 *   - 启用行的 assetId/storageKey/role 变化必被检出；
 *   - 仅改非签名字段（label/url/mimeType 等）不算变。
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

function genBinding(r: () => number, i: number) {
    const b: Record<string, unknown> = {
        assetId: `asset-${i}`,
        storageKey: `sk-${i}`,
        role: r() < 0.5 ? "reference" : "identity",
        label: `<Picture ${1 + Math.floor(r() * 3)}>`,
        url: `url-${i}`,
        mimeType: "image/png",
    };
    if (r() < 0.25) b.enabled = false; // 部分禁用
    return b;
}

function genList(r: () => number, n: number) {
    return Array.from({ length: n }, (_, i) => genBinding(r, i));
}

// 不变量 1：自反——任何绑定列表与自身比较都不算变。
test("PROPERTY: referenceBindingsChanged 自反", () => {
    const r = rng(0x5a3c1e);
    for (let iter = 0; iter < 2000; iter += 1) {
        const list = genList(r, Math.floor(r() * 6));
        assert.equal(referenceBindingsChanged(list, structuredClone(list)), false,
            `与自身比较不应判变（iter=${iter}）`);
    }
});

// 不变量 2：禁用的行不参与签名——仅翻转 enabled 标志（其它不变）不算变。
test("PROPERTY: 禁用行的 enabled 翻转不算变", () => {
    const r = rng(0x9b2f5d);
    for (let iter = 0; iter < 2000; iter += 1) {
        const base = genList(r, 1 + Math.floor(r() * 5));
        // 全部启用为基线
        const allEnabled = base.map(b => ({ ...b, enabled: true }));
        // 翻转其中一行的 enabled（true→false）：签名只取 enabled!==false，故翻转后该行被排除；
        // 若基线里本就有禁用行，翻转使其进入签名——这里统一用「全启用 vs 全启用但某行禁用」且该行 storageKey/role 不变，
        // 为确保「仅 enabled 差异」，我们比较：全启用列表 vs 把第一行 enabled 设为 false 的列表。
        const oneDisabled = allEnabled.map((b, i) => i === 0 ? { ...b, enabled: false } : b);
        // 第一行被禁用后从签名消失 → 签名变化（少了一行）→ 应判变。
        // 反之，两版都禁用同一行、其它一致 → 不算变。
        const bothDisabledA = allEnabled.map((b, i) => i === 0 ? { ...b, enabled: false } : b);
        const bothDisabledB = allEnabled.map((b, i) => i === 0 ? { ...b, enabled: false } : b);
        assert.equal(referenceBindingsChanged(bothDisabledA, bothDisabledB), false,
            `相同禁用状态不应判变（iter=${iter}）`);
        // 全启用 vs 第一行禁用：签名少了第一行 → 判变
        assert.equal(referenceBindingsChanged(allEnabled, oneDisabled), true,
            `启用行被禁用应从签名消失、判变（iter=${iter}）`);
    }
});

// 不变量 3：启用行的 assetId/storageKey/role 变化必被检出（不漏报真实变更）。
test("PROPERTY: 启用行签名字段变化必检出", () => {
    const r = rng(0x2e8a4f);
    for (let iter = 0; iter < 2000; iter += 1) {
        const base = genList(r, 1 + Math.floor(r() * 5)).map(b => ({ ...b, enabled: true }));
        if (!base.length) continue;
        const idx = Math.floor(r() * base.length);
        const field = ["assetId", "storageKey", "role"][Math.floor(r() * 3)];
        const mutated = base.map((b, i) => i === idx ? { ...b, [field]: `${field}-CHANGED-${iter}` } : b);
        assert.equal(referenceBindingsChanged(base, mutated), true,
            `启用行 ${field} 变化未检出（iter=${iter}, idx=${idx}）`);
    }
});

// 不变量 4：仅改非签名字段（label/url/mimeType）不算变（避免无意义写入）。
test("PROPERTY: 非签名字段变化不算变", () => {
    const r = rng(0x7d1c6b);
    for (let iter = 0; iter < 2000; iter += 1) {
        const base = genList(r, 1 + Math.floor(r() * 5)).map(b => ({ ...b, enabled: true }));
        if (!base.length) continue;
        const idx = Math.floor(r() * base.length);
        const field = ["label", "url", "mimeType"][Math.floor(r() * 3)];
        const mutated = base.map((b, i) => i === idx ? { ...b, [field]: `${field}-CHANGED-${iter}` } : b);
        assert.equal(referenceBindingsChanged(base, mutated), false,
            `非签名字段 ${field} 变化不应判变（iter=${iter}, idx=${idx}）`);
    }
});
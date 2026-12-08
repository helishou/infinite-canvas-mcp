import assert from "node:assert/strict";
import test from "node:test";
import { applyVoiceOverridesToGroups, applyVoiceOverridesToRefs } from "./auto-voice.js";
import type { VoiceOverrides } from "./auto-voice.js";

/**
 * 属性测试：把段级音色覆写应用（applyVoiceOverridesToGroups / applyVoiceOverridesToRefs）的不变量固化下来。
 * 覆写决定「本段某角色用哪条声音样本」——应用错误会让覆写丢失（音色错用本体）、或污染无覆写的组。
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

function genGroups(r: () => number, n: number) {
    const groups: Record<string, unknown> = {};
    for (let i = 0; i < n; i += 1) {
        groups[`g${i}`] = {
            characterName: `角色${i}`,
            voice: r() < 0.7 ? { storageKey: `body-sk-${i}`, url: `body-url-${i}`, name: `body-name-${i}` } : undefined,
            other: `meta-${i}`,
        };
    }
    return groups;
}

function genOverrides(r: () => number, groupKeys: string[]): VoiceOverrides {
    const overrides: VoiceOverrides = {};
    for (const k of groupKeys) {
        if (r() < 0.5) overrides[k] = { storageKey: `ov-sk-${k}`, ...(r() < 0.6 ? { url: `ov-url-${k}` } : {}), ...(r() < 0.4 ? { name: `ov-name-${k}` } : {}) };
    }
    return overrides;
}

// 不变量 1：无覆写时原样返回（identity）。
test("PROPERTY: 空覆写原样返回 groups", () => {
    const r = rng(0x5a3c1e);
    for (let iter = 0; iter < 2000; iter += 1) {
        const groups = genGroups(r, Math.floor(r() * 5));
        assert.deepEqual(applyVoiceOverridesToGroups(groups, {}), groups, `空覆写应原样返回（iter=${iter}）`);
    }
});

// 不变量 2：groupId 集合不变——覆写不增删组。
test("PROPERTY: groupId 集合不变", () => {
    const r = rng(0x9b2f5d);
    for (let iter = 0; iter < 2000; iter += 1) {
        const groups = genGroups(r, 1 + Math.floor(r() * 5));
        const keys = Object.keys(groups);
        const overrides = genOverrides(r, keys);
        const result = applyVoiceOverridesToGroups(groups, overrides);
        assert.deepEqual(Object.keys(result).sort(), keys.sort(), `groupId 集合被改变（iter=${iter}）`);
    }
});

// 不变量 3：无覆写的组保持原样（不被污染）。
test("PROPERTY: 无覆写的组原样保留", () => {
    const r = rng(0x2e8a4f);
    for (let iter = 0; iter < 2000; iter += 1) {
        const groups = genGroups(r, 1 + Math.floor(r() * 5));
        const keys = Object.keys(groups);
        const overrides = genOverrides(r, keys);
        const result = applyVoiceOverridesToGroups(groups, overrides);
        for (const k of keys) {
            if (!overrides[k]) {
                assert.deepEqual(result[k], groups[k], `无覆写的组 ${k} 被改动（iter=${iter}）`);
            }
        }
    }
});

// 不变量 4：有覆写的组，voice.storageKey 被覆写值替换；覆写带 url/name 时同步进 voice。
test("PROPERTY: 有覆写的组 voice 被正确合并", () => {
    const r = rng(0x7d1c6b);
    for (let iter = 0; iter < 2000; iter += 1) {
        const groups = genGroups(r, 1 + Math.floor(r() * 5));
        const keys = Object.keys(groups);
        const overrides = genOverrides(r, keys);
        const result = applyVoiceOverridesToGroups(groups, overrides);
        for (const k of Object.keys(overrides)) {
            const ov = overrides[k];
            const voice = (result[k] as Record<string, unknown>)?.voice as Record<string, unknown> | undefined;
            assert.ok(voice, `组 ${k} 应有 voice（iter=${iter}）`);
            assert.equal(voice.storageKey, ov.storageKey, `storageKey 应被覆写（iter=${iter}, k=${k}）`);
            if (ov.url) assert.equal(voice.url, ov.url, `url 应同步（iter=${iter}, k=${k}）`);
            if (ov.name) assert.equal(voice.name, ov.name, `name 应同步（iter=${iter}, k=${k}）`);
        }
    }
});

// 不变量 5：applyVoiceOverridesToRefs——无覆写的 ref 原样、有覆写的 ref storageKey 被替换、数量与顺序不变。
test("PROPERTY: refs 覆写保序保量、storageKey 替换", () => {
    const r = rng(0x5e8f2a);
    for (let iter = 0; iter < 2000; iter += 1) {
        const n = Math.floor(r() * 5);
        const refs = Array.from({ length: n }, (_, i) => ({ groupId: `g${i}`, id: `ref-${i}`, storageKey: `old-sk-${i}`, label: `L${i}` }));
        const overrides = genOverrides(r, refs.map(x => x.groupId));
        const result = applyVoiceOverridesToRefs(refs, overrides);
        assert.equal(result.length, refs.length, `ref 数量改变（iter=${iter}）`);
        for (let i = 0; i < refs.length; i += 1) {
            const ref = refs[i], out = result[i];
            assert.equal(out.groupId, ref.groupId, `顺序/groupId 改变（iter=${iter}, i=${i}）`);
            const ov = overrides[ref.groupId];
            if (ov) assert.equal(out.storageKey, ov.storageKey, `有覆写的 ref storageKey 应替换（iter=${iter}）`);
            else assert.equal(out.storageKey, ref.storageKey, `无覆写的 ref storageKey 应保留（iter=${iter}）`);
        }
    }
});
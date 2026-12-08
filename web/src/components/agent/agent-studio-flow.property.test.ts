import assert from "node:assert/strict";
import test from "node:test";
import { inferProductionStageKey, inferProductionStageValue, type StudioFlowSignals } from "./agent-studio-flow";
import { PRODUCTION_STAGE_KEYS, type ProductionStageKey } from "@/pages/drama/production-progress";

/**
 * 属性测试：把「总流程阶段推断」修过的 bug 固化成不变量，而不是只测几个样例。
 *
 * 背景 bug（2026-12-08）：游标缺失时推断给每段独立判证据，hasFinal 把 current 跳到 clips，
 * 而 spatial/keyframes 没有独立证据就被判 pending，界面出现「剪辑进行中、关键帧/站位未开始」
 * 这种自相矛盾的展示。修复后 done 必须与 current 单调一致。
 *
 * 下面用确定性伪随机生成器穷举信号组合，验证这些不变量对任意输入都成立——
 * 任何回退（重新引入非单调推断）都会在这里被抓住，而不是等用户在界面上看见矛盾。
 */

// 确定性 PRNG（mulberry32）：不依赖外部库，可复现。
function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const countGen = (r: () => number) => Math.floor(r() * 60); // 0..59，覆盖 0 与非 0
function signalsGen(r: () => number): StudioFlowSignals {
    return {
        shots: countGen(r),
        segments: countGen(r),
        videoClips: countGen(r),
        keyframes: countGen(r),
        assets: countGen(r),
        hasFinal: r() < 0.5,
    };
}

const hasAnyEvidence = (s: StudioFlowSignals) =>
    s.shots > 0 || s.segments > 0 || s.videoClips > 0 || s.keyframes > 0 || s.assets > 0 || s.hasFinal;

// 不变量 1：done 必须与 current 单调一致——current 之前的每一段都在 done 里。
// 这正是修复的 bug：旧实现会让 current 之前的某段（如 spatial/keyframes）漏出 done。
test("PROPERTY: done 与 current 单调一致（current 之前的段全部完成）", () => {
    const r = rng(0x57c9a1);
    for (let i = 0; i < 4000; i += 1) {
        const s = signalsGen(r);
        if (!hasAnyEvidence(s)) continue; // 全空不推断，交给下一条不变量
        const value = inferProductionStageValue(s);
        assert.ok(value, "有证据时不应返回 null");
        const currentOrder = PRODUCTION_STAGE_KEYS.indexOf(value!.current as ProductionStageKey);
        const done = new Set(value!.done as readonly string[]);
        for (let order = 0; order < currentOrder; order += 1) {
            assert.ok(done.has(PRODUCTION_STAGE_KEYS[order]),
                `current=${value!.current} 之前的 ${PRODUCTION_STAGE_KEYS[order]} 不在 done 里（signals=${JSON.stringify(s)}）`);
        }
    }
});

// 不变量 2：current 自身绝不出现在 done 里（current 是「进行中」，不是「已完成」）。
test("PROPERTY: current 不属于 done", () => {
    const r = rng(0x2f8b3d);
    for (let i = 0; i < 4000; i += 1) {
        const s = signalsGen(r);
        if (!hasAnyEvidence(s)) continue;
        const value = inferProductionStageValue(s);
        assert.ok(value, "有证据时不应返回 null");
        assert.ok(!(value!.done as readonly string[]).includes(value!.current as string),
            `current=${value!.current} 不应同时出现在 done 里（signals=${JSON.stringify(s)}）`);
    }
});

// 不变量 3：done 恰好是 current 之前的所有段（不多不少）——修复后 done = slice(0, currentOrder)。
test("PROPERTY: done 恰好等于 current 之前的全部段", () => {
    const r = rng(0x9a1c4e);
    for (let i = 0; i < 4000; i += 1) {
        const s = signalsGen(r);
        if (!hasAnyEvidence(s)) continue;
        const value = inferProductionStageValue(s);
        assert.ok(value, "有证据时不应返回 null");
        const currentOrder = PRODUCTION_STAGE_KEYS.indexOf(value!.current as ProductionStageKey);
        const expected = PRODUCTION_STAGE_KEYS.slice(0, currentOrder);
        assert.deepEqual([...(value!.done as ProductionStageKey[])].sort(), [...expected].sort(),
            `done 应恰好是 current=${value!.current} 之前的段（signals=${JSON.stringify(s)}）`);
    }
});

// 不变量 4：current 是「有证据的最靠后阶段」——从后往前第一个有证据的段。
// 验证推断没有跳过证据、也没有停在更靠前的段。
test("PROPERTY: current 是有证据的最靠后阶段", () => {
    const r = rng(0x6d2f8a);
    const evidenceAt = (s: StudioFlowSignals, key: ProductionStageKey): boolean => {
        switch (key) {
            case "clips": return s.videoClips > 0; // 修复后：只有真正出片才算剪辑，hasFinal 不再单独触发
            case "keyframes": return s.keyframes > 0;
            case "shots": return s.segments > 0 || s.shots > 0;
            case "spatial": return false; // 空间段无独立信号证据
            case "assets": return s.assets > 0;
            case "script": return true; // 兜底
        }
    };
    for (let i = 0; i < 4000; i += 1) {
        const s = signalsGen(r);
        if (!hasAnyEvidence(s)) continue;
        const current = inferProductionStageKey(s);
        // current 之后的段（更靠后）不应有证据——否则 current 应该更靠后。
        const currentOrder = PRODUCTION_STAGE_KEYS.indexOf(current);
        for (let order = currentOrder + 1; order < PRODUCTION_STAGE_KEYS.length; order += 1) {
            assert.ok(!evidenceAt(s, PRODUCTION_STAGE_KEYS[order]),
                `current=${current} 但更靠后的 ${PRODUCTION_STAGE_KEYS[order]} 也有证据（signals=${JSON.stringify(s)}）`);
        }
    }
});

// 不变量 5：完全无证据（所有计数为 0 且无成片）返回 null，界面据此退回计划流而不是假称 0/6。
// 注意 hasFinal=true 本身算证据（成片存在），不在此列。
test("PROPERTY: 完全无证据信号返回 null", () => {
    const r = rng(0x1e7b5c);
    for (let i = 0; i < 2000; i += 1) {
        const s: StudioFlowSignals = { shots: 0, segments: 0, videoClips: 0, keyframes: 0, assets: 0, hasFinal: false };
        assert.equal(inferProductionStageValue(s), null, "全零且无成片应返回 null");
        void r;
    }
    // 反向对照：hasFinal=true 是证据，不应返回 null。
    assert.notEqual(inferProductionStageValue({ shots: 0, segments: 0, videoClips: 0, keyframes: 0, assets: 0, hasFinal: true }), null,
        "hasFinal=true 属证据，不应返回 null");
});

// 不变量 6：hasFinal 但零出片/零分镜时，current 绝不落在 clips（这正是用户报的「没在剪辑却显示剪辑进行中」）。
test("PROPERTY: 无出片进度时 current 绝不落在 clips", () => {
    const r = rng(0x4c8e2f);
    for (let i = 0; i < 4000; i += 1) {
        const s = signalsGen(r);
        if (s.videoClips > 0) continue; // 有出片才算剪辑
        if (!hasAnyEvidence(s)) continue;
        const value = inferProductionStageValue(s);
        assert.ok(value, "有证据时不应返回 null");
        // hasFinal 单独存在（无 shots/segments/keyframes/assets/videoClips）时 current 是 clips（兜底），
        // 那种情况界面显示「剪辑进行中」但 done 为空、且这是「成片已存在」的兜底口径，属可接受。
        // 真正要堵的是：有分镜/段证据却因 hasFinal 跳到 clips。
        if (s.shots > 0 || s.segments > 0) {
            assert.notEqual(value!.current, "clips",
                `有分镜证据（shots=${s.shots} segments=${s.segments}）却因 hasFinal 跳到 clips（signals=${JSON.stringify(s)}）`);
        }
    }
});
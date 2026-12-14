import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSpeakerName, isNarratorSpeaker } from "./auto-voice.js";

/**
 * 属性测试：把说话人名字规范化（normalizeSpeakerName）与旁白判定（isNarratorSpeaker）的不变量固化下来。
 * 这两个函数决定对白归到哪个音色、是否走旁白音色——规范化不一致会让同一说话人被判成不同人、
 * 或旁白漏判走成角色音色。用随机字符串穷举验证。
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

const CHARS = "abcXYZ019 _-.,!@#%^&*()[]{}旁白narrator画外音角色甲乙丙 space tab";
function genStr(r: () => number): string {
    const n = Math.floor(r() * 12);
    let s = "";
    for (let i = 0; i < n; i += 1) s += CHARS[Math.floor(r() * CHARS.length)];
    return s;
}

// 不变量 1：规范化幂等——normalize(normalize(x)) === normalize(x)。
test("PROPERTY: normalizeSpeakerName 幂等", () => {
    const r = rng(0x3f8a2c);
    for (let i = 0; i < 3000; i += 1) {
        const s = genStr(r);
        const once = normalizeSpeakerName(s);
        const twice = normalizeSpeakerName(once);
        assert.equal(twice, once, `幂等失败：${JSON.stringify(s)} → ${JSON.stringify(once)} → ${JSON.stringify(twice)}`);
    }
});

// 不变量 2：规范化结果不含空格与标点（\s 与 \p{P} 已被剥除）。
test("PROPERTY: 规范化结果无空格无标点", () => {
    const r = rng(0x9c1e5d);
    for (let i = 0; i < 3000; i += 1) {
        const out = normalizeSpeakerName(genStr(r));
        assert.ok(!/[\s\p{P}]/u.test(out), `规范化结果仍含空格/标点：${JSON.stringify(out)}`);
    }
});

// 不变量 3：等价输入归一到同一键——大小写/空白/标点差异不应改变规范化结果。
test("PROPERTY: 大小写与空白标点差异归一", () => {
    const r = rng(0x2d7b4e);
    for (let i = 0; i < 2000; i += 1) {
        const base = genStr(r);
        const upper = base.toUpperCase();
        const spaced = "  " + base + "  ";
        assert.equal(normalizeSpeakerName(upper), normalizeSpeakerName(base), `大小写未归一：${JSON.stringify(base)}`);
        assert.equal(normalizeSpeakerName(spaced), normalizeSpeakerName(base), `空白未归一：${JSON.stringify(base)}`);
    }
});

// 不变量 4：旁白判定与规范化一致——旁白/ narrator / 画外音（含大小写、空白、标点变体）都判为旁白。
test("PROPERTY: 旁白判定覆盖规范化变体", () => {
    const variants = ["旁白", " narrator ", "NARRATOR", "画外音", "旁 白", "narrator!", " 画外音 "];
    for (const v of variants) {
        assert.ok(isNarratorSpeaker(v), `旁白变体未识别：${JSON.stringify(v)}（规范化=${JSON.stringify(normalizeSpeakerName(v))}）`);
    }
    // 非旁白角色不应误判
    for (const v of ["角色甲", "陆沉", "慕璃", "narrators", "旁白者"]) {
        assert.ok(!isNarratorSpeaker(v), `非旁白被误判：${JSON.stringify(v)}`);
    }
});

// 不变量 5：isNarratorSpeaker 对规范化结果稳定——先规范化再判定，与直接判定一致（判定只依赖规范化键）。
test("PROPERTY: 旁白判定只依赖规范化键", () => {
    const r = rng(0x8a4f1c);
    for (let i = 0; i < 2000; i += 1) {
        const s = genStr(r);
        const norm = normalizeSpeakerName(s);
        assert.equal(isNarratorSpeaker(s), isNarratorSpeaker(norm),
            `判定应只依赖规范化键：${JSON.stringify(s)} vs ${JSON.stringify(norm)}`);
    }
});
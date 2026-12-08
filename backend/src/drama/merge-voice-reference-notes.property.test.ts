import assert from "node:assert/strict";
import test from "node:test";
import { mergeVoiceReferenceNotes } from "./auto-voice.js";

/**
 * 属性测试：把 mergeVoiceReferenceNotes 的合并不变量固化下来。
 *
 * 该函数把运行时上限注记并入既有音色参考注记：保留合法既有注记（groupId 为 string、
 * code≠audio_reference_limit、sent===false）原序，再追加 runtime 注记并按 groupId:code 去重。
 * 合并 bug 会让注记丢失/重复/混入不该有的类型（如 audio_reference_limit 或 sent!==false）。
 */

type Note = { groupId: string; characterName: string; code: string; reason: string; sent: boolean };
const CODES = ["voice_sample_missing", "mode_not_supported", "audio_reference_limit"] as const;

function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function genNote(r: () => number, groupId: string): Note {
    return {
        groupId,
        characterName: `角色-${groupId}`,
        code: CODES[Math.floor(r() * CODES.length)],
        reason: `原因-${groupId}`,
        sent: r() < 0.8, // 多数 sent===false（合法保留），少数 true（应被过滤）
    };
}

const key = (n: Note) => `${n.groupId}:${n.code}`;
const isValidExisting = (n: Note) => typeof n.groupId === "string" && n.code !== "audio_reference_limit" && n.sent === false;

// 不变量 1：合法既有注记原序保留在结果前部。
test("PROPERTY: 合法既有注记原序保留", () => {
    const r = rng(0x4a7c1e);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = Array.from({ length: Math.floor(r() * 6) }, (_, i) => genNote(r, `g${i}`));
        const runtime: Note[] = [];
        const result = mergeVoiceReferenceNotes(existing, runtime) as Note[];
        const validExisting = existing.filter(isValidExisting);
        // 结果前部应恰为合法既有注记（原序）
        assert.equal(result.length >= validExisting.length, true);
        for (let i = 0; i < validExisting.length; i += 1) {
            assert.equal(key(result[i]), key(validExisting[i]),
                `第 ${i} 个合法既有注记应原序保留（iter=${iter}）`);
        }
    }
});

// 不变量 2：结果无重复 groupId:code（去重）。
test("PROPERTY: 结果按 groupId:code 去重", () => {
    const r = rng(0x9b2f5d);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = Array.from({ length: Math.floor(r() * 5) }, (_, i) => genNote(r, `g${i}`));
        // runtime 故意制造与 existing 相同 groupId 的注记，压测去重
        const runtime = Array.from({ length: Math.floor(r() * 4) }, (_, i) => genNote(r, `g${i % 3}`));
        const result = mergeVoiceReferenceNotes(existing, runtime) as Note[];
        const keys = result.map(key);
        const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
        assert.deepEqual(dup, [], `结果出现重复 groupId:code ${JSON.stringify(dup)}（iter=${iter}）`);
    }
});

// 不变量 3（设计意图，见 h3-runner.ts:1404「只以本次实际超限覆盖旧的 audio_reference_limit」）：
// 既有 audio_reference_limit 注记被丢弃，runtime 的 audio_reference_limit 注记被加入——
// 结果里的 limit 注记只反映本次运行，不留过期数据。
test("PROPERTY: 旧 audio_reference_limit 被丢弃、runtime 的保留", () => {
    const r = rng(0x2e8a4f);
    for (let iter = 0; iter < 2000; iter += 1) {
        const oldLimit: Note = { groupId: "old-limit", characterName: "old", code: "audio_reference_limit", reason: "stale limit", sent: false };
        const existing: Note[] = [
            oldLimit,
            ...Array.from({ length: Math.floor(r() * 3) }, (_, i) => genNote(r, `g${i}`).code === "audio_reference_limit" ? { ...genNote(r, `g${i}`), code: "voice_sample_missing" as const } : genNote(r, `g${i}`)),
        ];
        const runtimeLimit: Note = { groupId: "rt-limit", characterName: "rt", code: "audio_reference_limit", reason: "current limit", sent: false };
        const result = mergeVoiceReferenceNotes(existing, [runtimeLimit]) as Note[];
        const resultCodes = result.map(n => n.code);
        // 旧 limit（old-limit）必须被丢弃
        assert.ok(!result.some(n => n.groupId === "old-limit"),
            `旧 audio_reference_limit 注记应被丢弃（iter=${iter}）：${JSON.stringify(resultCodes)}`);
        // runtime limit 必须保留
        assert.ok(result.some(n => n.groupId === "rt-limit" && n.code === "audio_reference_limit"),
            `runtime audio_reference_limit 注记应保留（iter=${iter}）：${JSON.stringify(resultCodes)}`);
    }
});

// 不变量 4：sent!==false 的既有注记被过滤（只有 sent===false 才保留）。
test("PROPERTY: sent!==false 的既有注记被过滤", () => {
    const r = rng(0x7d1c6b);
    for (let iter = 0; iter < 2000; iter += 1) {
        const existing = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => ({ ...genNote(r, `g${i}`), sent: true }));
        const result = mergeVoiceReferenceNotes(existing, []) as Note[];
        assert.deepEqual(result, [], `sent!==false 的既有注记应被全部过滤（iter=${iter}）：${JSON.stringify(result)}`);
    }
});

// 不变量 5：runtime 注记中，groupId:code 未出现过的被追加（不丢新注记）。
test("PROPERTY: runtime 新注记被追加", () => {
    const r = rng(0x5e8f2a);
    for (let iter = 0; iter < 1500; iter += 1) {
        const existing = Array.from({ length: Math.floor(r() * 3) }, (_, i) => ({ ...genNote(r, `old${i}`), sent: false, code: "voice_sample_missing" as const }));
        const existingKeys = new Set(existing.map(key));
        // runtime 用全新 groupId，确保不与 existing 冲突
        const runtime = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => ({ ...genNote(r, `new${i}`), sent: false, code: "mode_not_supported" as const }));
        const result = mergeVoiceReferenceNotes(existing, runtime) as Note[];
        const resultKeys = new Set(result.map(key));
        for (const rn of runtime) {
            if (!existingKeys.has(key(rn))) {
                assert.ok(resultKeys.has(key(rn)), `runtime 新注记 ${key(rn)} 未追加（iter=${iter}）`);
            }
        }
    }
});
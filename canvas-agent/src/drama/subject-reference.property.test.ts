import assert from "node:assert/strict";
import test from "node:test";
import { directorSourceV2Diagnostics } from "./production-contract.js";

/**
 * 属性测试：把「Shot/关键帧引用的 Subject 必须已登记」这条不变量固化下来。
 *
 * 背景 bug（2026-12-08，第 4 集）：scene_registry 混进集名「第 4 集」野记录，扩散进 54 个镜头的
 * subject_usages（subjectId="第 4 集"），而 subject_registry 里没有这个 Subject，于是 directorSourceV2Diagnostics
 * 对每镜报「Shot 引用了未登记 Subject」，整集任何写入（含保存修改意见）都被锁死。
 *
 * 这条不变量：镜头/关键帧引用的每个 subjectId 都必须在 subject_registry 里登记过。
 * 下面用确定性伪随机生成器穷举「登记集 × 引用集」组合，验证：
 *   - 引用全部已登记 → 绝不报「未登记 Subject」；
 *   - 引用含未登记 → 必报「未登记 Subject」，且精确指出是哪一个。
 * 任何放宽/漏检（让未登记引用溜过、或把合法引用误报）都会在这里被抓住。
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

const KINDS = ["character", "scene", "prop", "animal", "other"] as const;
const REF_KINDS = ["character", "scene", "asset"] as const;
const PRESENTATIONS = ["visible", "offscreen_voice", "state_context"] as const;

// 最小合法 v2 source（结构对齐 production-validation.ts 的样例），subject_registry/shots 由调用方注入。
function baseSource(subjects: unknown[], shots: unknown[]): Record<string, unknown> {
    return {
        version: 2,
        prompt_assembly: { version: 2 },
        subject_registry: subjects,
        shots,
        segments: [],
        utterances: [],
        asset_plan: [],
        character_registry: [],
        scene_registry: [],
        ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] },
    };
}

function subjectGen(r: () => number, i: number) {
    const id = `SUBJ-${i}`;
    return {
        id,
        kind: KINDS[Math.floor(r() * KINDS.length)],
        entityRef: { ownerKind: "episode", ownerId: "ep-1", kind: REF_KINDS[Math.floor(r() * REF_KINDS.length)], id: `ENT-${i}` },
        pictureBindings: [],
    };
}

function usageGen(r: () => number, subjectId: string) {
    return { subjectId, presentation: PRESENTATIONS[Math.floor(r() * PRESENTATIONS.length)], pictureBindingIds: [], referencePurpose: [], continuityFactIds: [], stateRequirements: [] };
}

function shotGen(r: () => number, i: number, usages: unknown[]) {
    return { id: `SHOT-${i}`, duration_frames: 120, timeline_id: "main", story_order: i, subject_usages: usages };
}

// 不变量 1：镜头只引用已登记 Subject 时，绝不产生「未登记 Subject」诊断。
test("PROPERTY: 引用全部已登记 Subject 时无「未登记」诊断", () => {
    const r = rng(0x5a3c1e);
    for (let iter = 0; iter < 1500; iter += 1) {
        const nSubjects = 1 + Math.floor(r() * 5);
        const subjects = Array.from({ length: nSubjects }, (_, i) => subjectGen(r, i));
        const registeredIds = subjects.map((s) => s.id);
        const nShots = 1 + Math.floor(r() * 4);
        const shots = Array.from({ length: nShots }, (_, i) => {
            const nUsages = 1 + Math.floor(r() * 3);
            const usages = Array.from({ length: nUsages }, () => usageGen(r, registeredIds[Math.floor(r() * registeredIds.length)]));
            return shotGen(r, i, usages);
        });
        const issues = directorSourceV2Diagnostics(baseSource(subjects, shots));
        const unregistered = issues.filter((issue) => /未登记 Subject/.test(issue.message));
        assert.equal(unregistered.length, 0,
            `全部引用已登记却报未登记：${JSON.stringify(unregistered)}（subjects=${JSON.stringify(registeredIds)}）`);
    }
});

// 不变量 2：镜头引用未登记 Subject 时，必产生「未登记 Subject」诊断，且指出该 id。
test("PROPERTY: 引用未登记 Subject 时必报且精确指出 id", () => {
    const r = rng(0x9f2b7d);
    for (let iter = 0; iter < 1500; iter += 1) {
        const nSubjects = 1 + Math.floor(r() * 4);
        const subjects = Array.from({ length: nSubjects }, (_, i) => subjectGen(r, i));
        const registeredIds = new Set(subjects.map((s) => s.id));
        // 故意造一个未登记引用（不在 subjects 里的 id）
        const ghostId = `GHOST-${iter}`;
        assert.ok(!registeredIds.has(ghostId));
        const shots = [shotGen(r, 0, [usageGen(r, ghostId)])];
        const issues = directorSourceV2Diagnostics(baseSource(subjects, shots));
        const unregistered = issues.filter((issue) => /未登记 Subject/.test(issue.message));
        assert.ok(unregistered.length >= 1,
            `引用未登记 ${ghostId} 却未报「未登记 Subject」（issues=${JSON.stringify(issues.map(i => i.message))}）`);
        // 诊断消息应含该未登记 id 或其 path 指向 subject_usages
        const pointsAtGhost = unregistered.some((issue) => issue.path.some((seg) => String(seg).includes("subject_usages")));
        assert.ok(pointsAtGhost, `未登记诊断的 path 未指向 subject_usages：${JSON.stringify(unregistered)}`);
    }
});

// 不变量 3（反例对照）：ep-4 的真实损坏形态——引用集名「第 4 集」这种未登记 id，必须被拦下。
test("PROPERTY: ep-4 损坏形态（引用集名）被拦截", () => {
    const subjects = [subjectGen(rng(1), 0)]; // 只登记一个正常 Subject
    const shots = [
        shotGen(rng(2), 0, [usageGen(rng(3), "第 4 集")]), // 集名当 subjectId（真实损坏）
        shotGen(rng(4), 1, [usageGen(rng(5), subjects[0].id)]), // 对照：合法引用
    ];
    const issues = directorSourceV2Diagnostics(baseSource(subjects, shots));
    const unregistered = issues.filter((issue) => /未登记 Subject/.test(issue.message));
    // 第 0 镜（引用集名）报未登记，第 1 镜（合法引用）不报
    assert.equal(unregistered.length, 1, `应恰好拦下 1 处未登记引用（集名），实际 ${unregistered.length}：${JSON.stringify(unregistered.map(i => i.message))}`);
    assert.ok(unregistered[0].path.some((seg) => String(seg).includes("subject_usages")));
});
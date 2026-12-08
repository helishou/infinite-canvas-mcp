import assert from "node:assert/strict";
import test from "node:test";
import { modelEngine, rememberedModelForEngine, rememberModelByEngine, engineMismatch, type AgentEngine } from "./agent-engine-memory";
import type { AgentModel } from "@/stores/use-agent-store";

/**
 * 属性测试：把「导演引擎/模型选择」修过的 bug 固化成不变量。
 *
 * 背景 bug（2026-12-08）：
 *  - 切引擎后没联动模型，导致对话仍走旧引擎（hermes）；
 *  - 模型下拉出现重复行（同一模型 id 出现两次）。
 * 这里用确定性伪随机生成器穷举模型列表/引擎/回退组合，验证选择与记忆的不变量对任意输入成立。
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

const RUNTIMES = ["hermes", "codex", "loop", "llm", undefined] as const;
const ENGINES: (AgentEngine | "")[] = ["hermes", "codex", "loop", ""];

function modelGen(r: () => number, i: number): AgentModel {
    const runtime = RUNTIMES[Math.floor(r() * RUNTIMES.length)];
    return { id: `m${i}`, model: `model-${i}-${runtime ?? "none"}`, runtime } as AgentModel;
}

function modelsGen(r: () => number, n: number): AgentModel[] {
    return Array.from({ length: n }, (_, i) => modelGen(r, i));
}

// 不变量 1：modelEngine 把 runtime 归一到引擎；llm/无 runtime 归空（不参与记忆）。
test("PROPERTY: modelEngine 归一规则稳定", () => {
    const r = rng(0x7a1b2c);
    for (let i = 0; i < 2000; i += 1) {
        const m = modelGen(r, i);
        const eng = modelEngine(m);
        if (m.runtime === "hermes") assert.equal(eng, "hermes");
        else if (m.runtime === "codex") assert.equal(eng, "codex");
        else if (m.runtime === "loop") assert.equal(eng, "loop");
        else assert.equal(eng, "", "llm/无 runtime 应归空");
    }
});

// 不变量 2：指定引擎时，rememberedModelForEngine 返回的模型必属于该引擎（绝不跨引擎串模型）。
// engine="" 时函数不过滤（返回全列表的模型），故只对非空引擎断言归属。
test("PROPERTY: 指定引擎时选中的模型必属于该引擎", () => {
    const r = rng(0x3c9d1e);
    for (let i = 0; i < 3000; i += 1) {
        const models = modelsGen(r, Math.floor(r() * 8));
        const engine = ENGINES[Math.floor(r() * ENGINES.length)];
        if (!engine) continue; // 空引擎不过滤，归属断言不适用
        const picked = rememberedModelForEngine(models, engine, undefined, undefined);
        if (!picked) continue; // 该引擎无模型时返回空
        const inEngine = models.filter((m) => modelEngine(m) === engine);
        assert.ok(inEngine.some((m) => m.model === picked),
            `选中 ${picked} 不属于引擎 ${engine}（models=${JSON.stringify(models.map(m => m.model + ":" + m.runtime))}）`);
    }
});

// 不变量 3：记忆优先级——该引擎有记住的模型且仍在列表里时，必返回它（不被回退/默认抢走）。
test("PROPERTY: 记住的模型优先于回退与默认", () => {
    const r = rng(0x5e8f2a);
    for (let i = 0; i < 3000; i += 1) {
        const models = modelsGen(r, Math.floor(r() * 8));
        const engine = ENGINES[Math.floor(r() * ENGINES.length)];
        if (!engine) continue;
        const inEngine = models.filter((m) => modelEngine(m) === engine);
        if (!inEngine.length) continue;
        const remembered = inEngine[Math.floor(r() * inEngine.length)].model;
        const fallback = models.length ? models[Math.floor(r() * models.length)].model : undefined;
        const picked = rememberedModelForEngine(models, engine, { [engine]: remembered } as Partial<Record<AgentEngine, string>>, fallback);
        assert.equal(picked, remembered,
            `引擎 ${engine} 记住了 ${remembered}，应优先返回它（fallback=${fallback}）`);
    }
});

// 不变量 4：无记忆、回退模型也不在该引擎时，返回该引擎的 isDefault 或第一个（绝不返回别的引擎的模型）。
test("PROPERTY: 无记忆无回退时返回该引擎默认或首个", () => {
    const r = rng(0x9b4c7d);
    for (let i = 0; i < 3000; i += 1) {
        const models = modelsGen(r, Math.floor(r() * 8));
        const engine = ENGINES[Math.floor(r() * ENGINES.length)];
        if (!engine) continue;
        const inEngine = models.filter((m) => modelEngine(m) === engine);
        if (!inEngine.length) continue;
        const picked = rememberedModelForEngine(models, engine, {}, "not-in-any-engine");
        const expected = inEngine.find((m) => m.isDefault)?.model || inEngine[0].model;
        assert.equal(picked, expected, `应返回引擎 ${engine} 的默认或首个模型`);
    }
});

// 不变量 5：rememberModelByEngine 往返一致——记住的引擎/模型与模型自身归一结果吻合。
test("PROPERTY: 模型记忆往返一致", () => {
    const r = rng(0x2d6a8f);
    for (let i = 0; i < 2000; i += 1) {
        const m = modelGen(r, i);
        const byEngine = rememberModelByEngine({}, m);
        const eng = modelEngine(m);
        if (!eng) { assert.deepEqual(byEngine, {}, "无引擎的模型不应写入记忆"); continue; }
        assert.equal(byEngine[eng], m.model, `应把 ${m.model} 记到引擎 ${eng}`);
    }
});

// 不变量 6：engineMismatch 按线程前缀归一引擎，与目标引擎比较；空目标永不判冲突。
test("PROPERTY: engineMismatch 前缀归一与空目标语义", () => {
    const r = rng(0x8f1e3b);
    const prefixes = ["hermes-", "loop-", "codex-"] as const;
    for (let i = 0; i < 2000; i += 1) {
        const prefix = prefixes[Math.floor(r() * prefixes.length)];
        const threadId = prefix + "abc";
        const wanted = ENGINES[Math.floor(r() * ENGINES.length)];
        if (!wanted) { assert.equal(engineMismatch(threadId, wanted), false, "空目标不应判冲突"); continue; }
        const current: AgentEngine = prefix === "hermes-" ? "hermes" : prefix === "loop-" ? "loop" : "codex";
        assert.equal(engineMismatch(threadId, wanted), current !== wanted,
            `线程 ${threadId}（引擎 ${current}）vs 目标 ${wanted} 的冲突判定错误`);
    }
    // 空线程 id 永不判冲突。
    assert.equal(engineMismatch("", "loop"), false);
});
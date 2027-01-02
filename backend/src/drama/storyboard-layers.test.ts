/**
 * 分层拆镜纯函数与回执回归：用真实失败场景（坏 JSON、散文回包、批边界、ID 白名单、整集兼容）
 * 验证「可用性 / 省 token / 高质量」三条契约，不写复述实现的测试。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestFn } from "node:test";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { PipelineStore } from "./pipeline-store.js";
import { DramaPipeline } from "./pipeline.js";
import {
    buildStoryboardBatches, buildDecisionPrompt, buildExpansionPrompt, buildExpansionBatches, enrichDecisionScenes,
    mergeDecisionReplies, parseExpansionReply, applyExpansion, lastAnchorOf, flattenShots,
    extractQuotedDialogue, ensureQuotedDialogue,
    type LayeredInput,
} from "./storyboard-layers.js";

let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

const ENV = "ENV-SHRINE";
test("补齐同框旁听者及场景，台词提到的人和道具不自动入画", () => {
    const names = ["老李", "王大爷", "小李", "老张", "老赵", "支书"];
    const [scene] = enrichDecisionScenes([{ sceneKey: "room", sceneName: "会议室", environmentId: "room",
        beats: [{ title: "支书的提议", characterIds: ["0","1"], action: "老张、老李和老赵围住桌上的草图。",
            visual: "王大爷和小李坐在桌边旁听。", speaker: "老李", dialogue: "支书说建大棚。", seconds: 9 }] }],
        { characterRefs: names.map((name, i) => ({ id: String(i), name })),
          propRefs: [{id:"greenhouse",name:"大棚"},{id:"map",name:"草图"}], environments: [{id:"room",name:"会议室"}] });
    assert.deepEqual(scene.beats[0].characterIds, ["0","1","2","3","4"]);
    assert.deepEqual(scene.beats[0].propIds, ["map"]);
    assert.equal(scene.beats[0].sceneId, "room");
});
test("广播声与旁听者分栏时保留无对白动作，不把大棚主人和播音者挂进画面", () => {
    const [scene] = enrichDecisionScenes([{ sceneKey: "notice", sceneName: "公告栏", environmentId: "notice",
        beats: [{ title: "公示", action: "支书画外音", visual: "老赵默数分红比例",
            imagePrompt: "远景是老张去年先试种的那座小草莓大棚", speaker: "支书", dialogue: "请看公告。", seconds: 6 }] }],
        { characterRefs: ["支书", "老赵", "老张"].map(name => ({ id: name, name })),
          sceneRefs: [], environments: [{ id: "notice", name: "公告栏" }] });
    assert.deepEqual(scene.beats[0].characterIds, ["老赵"]);
    assert.equal(scene.beats[0].sceneId, "notice");
});

const input: LayeredInput = {
    chapterTitle: "第 5 集 · 山神庙",
    chapterBody: "第一段：刀客推门而入，少年抬起头。\n第二段：雨停月出，两人对视。\n\n【小说原文·台词必须逐字从这里提取到 beat 的 dialogue/speaker，不得改写或遗漏引号内的对白】\n刀客说：「你终于来了。」少年答：「我等了三年。」",
    environments: [{ id: ENV, name: "山神庙" }],
    characterRefs: [{ id: "CHAR-DAOKE", name: "刀客" }, { id: "CHAR-SHAONIAN", name: "少年" }],
    propRefs: [{ id: "PROP-DAO", name: "长刀" }],
    sceneRefs: [{ id: ENV, name: "山神庙" }],
    pacing: "舒缓",
    stylePrompt: "写实电影感",
    visualRules: "低饱和冷调，侧逆光",
    hook: "破门瞬间",
    cliffhanger: "三年之约",
    skillContent: "镜头语法：一镜一事，先建空间再切特写。".repeat(60),
};

test("L0 切批保留全部原文台词且不截断段落", () => {
    const batches = buildStoryboardBatches(input, { maxBatchChars: 24 });
    assert.ok(batches.length >= 2, "长正文应切成多批");
    assert.equal(batches[0].isFirst, true);
    assert.equal(batches[batches.length - 1].isLast, true);
    for (const batch of batches) {
        assert.ok(batch.bodyText.length <= 60, `单批正文不得超载：${batch.bodyText.length}`);
        assert.ok(batch.sourceBlock.includes("你终于来了"), "每批都带原文台词真值源");
        assert.ok(batch.sourceBlock.includes("我等了三年"), "每批都带原文台词真值源");
    }
    assert.equal(batches.map(b => b.bodyText).join("\n").includes("雨停月出"), true, "不得漏掉末段正文");
});

test("L1 提示词瘦身且不要求模型输出长文本画廊，全集票面仍逐批注入", () => {
    const batches = buildStoryboardBatches(input, { maxBatchChars: 24 });
    const first = buildDecisionPrompt(input, batches[0]);
    assert.doesNotMatch(first.system, /"demand":|"imagePrompt":|"videoPrompt":/, "决策层不再输出展示正文与画面三栏");
    assert.match(first.system, /写实电影感/);
    assert.match(first.system, /低饱和冷调/);
    assert.match(first.system, /CHAR-DAOKE｜刀客/);
    assert.match(first.user, /破门瞬间/, "首批带开场钩子");
    assert.doesNotMatch(first.user, /三年之约/, "首批不带结尾悬念");
    assert.match(buildDecisionPrompt(input, batches[batches.length - 1]).user, /三年之约/, "末批带结尾悬念");
    assert.ok(first.system.length < 3000, `技能正文需截断，实际 ${first.system.length}`);
    const anchored = buildDecisionPrompt(input, batches[1], {
        sceneName: "山神庙", environmentId: ENV, title: "推门", action: "刀客推门", dialogue: "你终于来了", imagePrompt: "",
    });
    assert.match(anchored.user, /上一批末镜锚点/, "跨批衔接契约必须显式注入");
});

test("坏回包与散文回包被拒绝，绝不把段落散文当真分镜", () => {
    const batches = buildStoryboardBatches(input, { maxBatchChars: 24 });
    assert.throws(() => mergeDecisionReplies([{ batchIndex: 0, raw: "【镜头 1】刀客推门而入。", model: "m" }], [batches[0]], input),
        /CHAPTER_DEMAND_JSON|CHAPTER_DEMAND_SCENES/);
    assert.throws(() => parseExpansionReply("不是 JSON", new Set([0])), /CHAPTER_EXPANSION_JSON/);
    assert.throws(() => parseExpansionReply(JSON.stringify({ beats: [{ index: 99, imagePrompt: "x" }] }), new Set([0])), /CHAPTER_EXPANSION_EMPTY/);
});

test("多批决策合并去重并确定性生成 demand，台词与 ID 白名单保持", () => {
    const batches = buildStoryboardBatches(input, { maxBatchChars: 24 });
    const reply1 = JSON.stringify({
        scenes: [{ sceneKey: "s1", sceneName: "山神庙", environmentId: ENV, beats: [
            { title: "推门", action: "刀客推门而入", shotSize: "中景", seconds: 3, dialogue: "你终于来了", speaker: "刀客", sourceQuote: "刀客说：「你终于来了。」", character_ids: ["CHAR-DAOKE", "CHAR-FAKE"], prop_ids: [], scene_id: ENV },
        ] }],
    });
    const reply2 = JSON.stringify({
        scenes: [{ sceneKey: "s1", sceneName: "山神庙", environmentId: ENV, beats: [
            { title: "推门", action: "刀客推门而入", shotSize: "中景", seconds: 3, dialogue: "你终于来了", speaker: "刀客", sourceQuote: "刀客说：「你终于来了。」", character_ids: ["CHAR-DAOKE"], prop_ids: [], scene_id: ENV },
            { title: "对视", action: "少年抬头与刀客对视", shotSize: "近景", seconds: 4, dialogue: "我等了三年", speaker: "少年", sourceQuote: "少年答：「我等了三年。」", character_ids: ["CHAR-SHAONIAN"], prop_ids: [], scene_id: ENV },
        ] }],
    });
    const merged = mergeDecisionReplies([
        { batchIndex: 0, raw: reply1, model: "m1" },
        { batchIndex: 1, raw: reply2, model: "m1" },
    ], batches, input);
    const beats = merged.scenes.flatMap(scene => scene.beats);
    assert.equal(beats.length, 2, "重复镜头须去重");
    assert.deepEqual(beats[0].characterIds, ["CHAR-DAOKE"], "白名单外的 CHAR-FAKE 须过滤");
    assert.equal(beats[1].dialogue, "我等了三年", "逐字台词须保留");
    assert.match(merged.demand, /【场景：山神庙】/);
    assert.match(merged.demand, /【镜头 2】/);
    assert.match(merged.demand, /少年：我等了三年/);
    assert.equal(lastAnchorOf(merged.scenes)?.dialogue, "我等了三年");
});

test("整集回包提前收敛，兼容一次返回全集的旧模型与替身", () => {
    const batches = buildStoryboardBatches(input, { maxBatchChars: 24 });
    const whole = JSON.stringify({
        demand: "【场景：山神庙】\n【镜头 1】",
        scenes: [{ sceneKey: "s1", sceneName: "山神庙", environmentId: ENV, beats: [1, 2, 3, 4].map(n => ({
            title: `镜${n}`, visual: `动作${n}`, seconds: 3,
        })) }],
    });
    const merged = mergeDecisionReplies([{ batchIndex: 0, raw: whole, model: "legacy" }], batches, input);
    assert.equal(merged.fullEpisodeReply, true);
    assert.equal(merged.scenes[0].beats.length, 4);
});

test("L2 扩写按场景分批、首镜锚点注入、结果回填且不改剧情字段", () => {
    const targetInput: LayeredInput = { ...input, chapterBody: "一段正文" };
    const batches = buildStoryboardBatches(targetInput);
    const decided = mergeDecisionReplies([{
        batchIndex: 0,
        raw: JSON.stringify({ scenes: [{ sceneKey: "s1", sceneName: "山神庙", environmentId: ENV, beats: [
            { title: "推门", action: "刀客推门", shotSize: "中景", seconds: 3, dialogue: "你终于来了", speaker: "刀客" },
            { title: "抬头", action: "少年抬头", shotSize: "近景", seconds: 3 },
        ] }] }),
        model: "m",
    }], batches, targetInput);
    const targets = flattenShots(decided.scenes);
    const groups = buildExpansionBatches(targets);
    assert.equal(groups.length, 1);
    const prompt = buildExpansionPrompt(targetInput, groups[0].targets);
    assert.match(prompt.system, /场景首镜完整写环境陈设与光线/);
    assert.match(prompt.system, /后续镜头只写相对首镜新增或变化的部分/);
    assert.match(prompt.user, /index=0/);
    assert.match(prompt.user, /index=1/);
    const items = parseExpansionReply(JSON.stringify({ beats: [
        { index: 0, imagePrompt: "山神庙内，刀客背对门框，冷侧光勾出肩线", videoPrompt: "0-3 秒推门入画" },
        { index: 1, imagePrompt: "少年抬眼，视线越过长刀", videoPrompt: "0-3 秒缓缓抬眼" },
    ] }), new Set([0, 1]));
    const expanded = applyExpansion(decided.scenes, items);
    assert.equal(expanded[0].beats[0].imagePrompt, "山神庙内，刀客背对门框，冷侧光勾出肩线");
    assert.equal(expanded[0].beats[0].dialogue, "你终于来了", "扩写不得改动决策层对白");
});

test("批次回执在真实 SQLite 上按摘要续跑，写稿成功后清除", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-layers-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    try {
        store.saveRuntimeSetting("storyboard.layers.receipt.ep5", { digest: "d1", replies: [{ batchIndex: 0, raw: "{}", model: "m" }], expansions: [] });
        assert.deepEqual(store.runtimeSetting("storyboard.layers.receipt.ep5"), {
            digest: "d1", replies: [{ batchIndex: 0, raw: "{}", model: "m" }], expansions: [],
        });
        store.clearRuntimeSetting("storyboard.layers.receipt.ep5");
        assert.equal(store.runtimeSetting("storyboard.layers.receipt.ep5"), undefined);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("L2 扩写遇 Hermes ACP 瞬时会话失败时有界重试，不让半集镜头缺画面提示词", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-layers-retry-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    try {
        store.saveRuntimeSetting("storyboard.layers.enabled", true);
        store.saveRuntimeSetting("storyboard.layers.expand.inline", true);
        const pipeline = Object.create(DramaPipeline.prototype) as DramaPipeline & { store: PipelineStore };
        pipeline.store = store;
        const decisionReply = JSON.stringify({ scenes: [{ sceneKey: "s1", sceneName: "山神庙", environmentId: ENV, beats: [
            { title: "推门", action: "刀客推门", shotSize: "中景", seconds: 3, dialogue: "你终于来了", speaker: "刀客" },
            { title: "抬头", action: "少年抬头", shotSize: "近景", seconds: 3 },
        ] }] });
        const expansionReply = JSON.stringify({ beats: [
            { index: 0, imagePrompt: "山神庙内，冷侧光勾出刀客肩线，门框半开", videoPrompt: "0-3 秒推门入画" },
            { index: 1, imagePrompt: "少年抬眼，视线越过长刀，眼神一凝", videoPrompt: "0-3 秒缓缓抬眼" },
        ] });
        let calls = 0;
        const result = await (pipeline as any).runLayeredStoryboard({
            input: { ...input, chapterBody: "一段正文" },
            dramaId: "d1", episodeId: "ep-retry", allowExpand: true,
            generateStoryboard: async (prompt: string) => {
                calls++;
                if (!prompt.includes("场景首镜完整写环境陈设与光线")) return decisionReply;
                if (calls <= 2) throw new Error("TASK_FAILED: Hermes 会话创建失败：Internal error（code=-32603）");
                return expansionReply;
            },
        });
        assert.equal(calls, 3, "瞬时 ACP 会话失败应重试至成功，而非直接放弃扩写");
        assert.equal(result.scenes[0].beats[0].imagePrompt, "山神庙内，冷侧光勾出刀客肩线，门框半开");
        assert.equal(result.scenes[0].beats[1].videoPrompt, "0-3 秒缓缓抬眼");
        assert.equal(result.scenes[0].beats[0].dialogue, "你终于来了", "扩写不得改动决策层对白");
        assert.ok(store.runtimeSetting<any>("storyboard.layers.receipt.ep-retry").expansions.length === 2);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("弱模型只回 6 字段且漏一句台词时，后端确定性补齐 ID 绑定与逐字台词", () => {
    const body = "刀客推门而入，长刀横在胸前。\n\n【小说原文·台词必须逐字提取】\n刀客说：「你终于来了。」少年答：「我等了三年。」";
    const weakInput: LayeredInput = { ...input, chapterBody: body };
    const batches = buildStoryboardBatches(weakInput);
    assert.ok(batches.length <= 2);
    assert.ok(batches.every(b => b.bodyText.length <= 360), "单批正文须受弱模型负载上限约束");
    const prompt = buildDecisionPrompt(weakInput, batches[0]);
    assert.doesNotMatch(prompt.system, /"character_ids"|"sourceQuote"|"environmentId"/, "弱模型不再输出 ID/引用字段");
    assert.match(prompt.user, /你终于来了/, "台词逐字真值清单注入用户提示");
    // 弱模型漏掉第二句台词、且完全不写任何 ID 字段
    const weakReply = JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [
        { title: "推门", action: "刀客推门而入，长刀横在胸前", shotSize: "中景", seconds: 4, dialogue: "你终于来了", speaker: "刀客" },
        { title: "对峙", action: "少年抬头看着刀客", shotSize: "近景", seconds: 3, dialogue: "", speaker: "" },
    ] }] });
    const merged = mergeDecisionReplies([{ batchIndex: 0, raw: weakReply, model: "weak" }], batches, weakInput);
    const beats = merged.scenes.flatMap(s => s.beats);
    assert.equal(beats.length, 2);
    assert.deepEqual(beats[0].characterIds, ["CHAR-DAOKE"], "角色 ID 按名字确定性回填");
    assert.deepEqual(beats[0].propIds, ["PROP-DAO"], "道具 ID 按名字确定性回填");
    assert.equal(beats[0].sceneId, ENV, "场景 ID 按场景名确定性回填");
    assert.ok(beats.some(b => (b.dialogue || "").includes("我等了三年")), "漏掉的原文台词须逐字补齐");
    assert.equal(extractQuotedDialogue(batches[0].sourceBlock).length, 2);
    // 扩写批同样收缩到弱模型可稳定输出的上限
    const targets = flattenShots(merged.scenes);
    assert.ok(buildExpansionBatches(Array.from({ length: 10 }, (_, i) => ({ ...targets[0], globalIndex: i })))
        .every(group => group.targets.length <= 3), "扩写单批 ≤3 镜");
    assert.doesNotMatch(buildExpansionPrompt(weakInput, targets).user, /character_ids/, "扩写提示不含 ID 负担");
});

test("多句原文台词补挂到同一镜时逐句追加，绝不互相覆盖", () => {
    const sourceBlock = "【小说原文】\n「第一句台词。」「第二句台词。」「第三句台词。」";
    const scenes = mergeDecisionReplies([{
        batchIndex: 0,
        raw: JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [
            { title: "推门", action: "刀客推门", shotSize: "中景", seconds: 3, dialogue: "", speaker: "" },
        ] }] }),
        model: "weak",
    }], buildStoryboardBatches({ ...input, chapterBody: "刀客推门。\n\n" + sourceBlock }), { ...input, chapterBody: "刀客推门。\n\n" + sourceBlock }).scenes;
    const dialogue = scenes[0].beats[0].dialogue || "";
    for (const quote of extractQuotedDialogue(sourceBlock)) {
        assert.ok(dialogue.includes(quote), `原文台词被覆盖丢失：${quote}`);
    }
    assert.equal(ensureQuotedDialogue(scenes, sourceBlock), scenes, "已补齐时幂等不重复追加");
});


test("原文重复发言保留出现次数，跨镜同说话人不重复补整句", () => {
    const source = "刀客说：「你终于来了。」刀客说：「你终于来了。」";
    assert.deepEqual(extractQuotedDialogue(source), ["你终于来了。", "你终于来了。"]);
    const raw = JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [
        { title: "前半", action: "刀客说话", seconds: 3, dialogue: "你终于", speaker: "刀客" },
        { title: "后半", action: "刀客说话", seconds: 3, dialogue: "来了", speaker: "刀客" },
        { title: "重复", action: "刀客说话", seconds: 3, dialogue: "你终于来了", speaker: "刀客" },
    ] }] });
    const one = { ...input, chapterBody: "刀客进门。\n\n【小说原文】\n" + source };
    const merged = mergeDecisionReplies([{ batchIndex: 0, raw, model: "test" }], buildStoryboardBatches(one), one);
    assert.deepEqual(merged.scenes.flatMap(s => s.beats.map(b => b.dialogue)), ["你终于", "来了", "你终于来了"]);
});
test("回到同场景时保持 A B A 时间顺序", () => {
    const one = { ...input, chapterBody: "刀客进门。" };
    const raw = JSON.stringify({ scenes: ["山神庙", "树林", "山神庙"].map((sceneName, i) => ({
        sceneName, environmentId: ENV, beats: [{ title: "镜" + i, action: "动作" + i, seconds: 3 }],
    })) });
    const merged = mergeDecisionReplies([{ batchIndex: 0, raw, model: "test" }], buildStoryboardBatches(one), one);
    assert.deepEqual(merged.scenes.map(s => s.sceneName), ["山神庙", "树林", "山神庙"]);
});

test("whole episode paid receipt survives reopen and changing model invalidates it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-full-receipt-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    let store = new PipelineStore(file);
    try {
        const body = ["刀客推开山神庙大门".repeat(45), "少年抬起头".repeat(60)].join("\n");
        const testInput = { ...input, chapterBody: body };
        const batches = buildStoryboardBatches(testInput);
        assert.ok(batches.length > 1);
        const total = batches.reduce((n, batch) => n + batch.expectedShots, 0);
        const reply = JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: Array.from({ length: total }, (_, n) =>
            ({ title: "镜" + n, action: n === total - 1 ? batches.at(-1)!.bodyText.slice(-32) : "动作" + n, shotSize: "中景", seconds: 3 })) }] });
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        let calls = 0;
        const args = { input: testInput, dramaId: "d", episodeId: "ep-full", allowExpand: false, modelKey: "first",
            generateStoryboard: async () => { calls++; return reply; } };
        await pipeline.runLayeredStoryboard(args);
        assert.equal(calls, 1);
        store.close();
        store = new PipelineStore(file);
        pipeline.store = store;
        await pipeline.runLayeredStoryboard(args);
        assert.equal(calls, 1, "restart must not pay for the remaining batches");
        await pipeline.runLayeredStoryboard({ ...args, modelKey: "second" });
        assert.equal(calls, 2, "changed model invalidates the old receipt");
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("invalid completed decision performs one narrow repair, never backup model rewrites", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-bounded-repair-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    try {
        store.saveRuntimeSetting("storyboard.layers.modelFallback", ["backup-one", "backup-two"]);
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        const phases: string[] = [];
        const args = { input: { ...input, chapterBody: "一段正文" }, dramaId: "d", episodeId: "ep-repair",
            allowExpand: false, primaryModel: "primary",
            generateStoryboard: async (_prompt: string, phase: string) => {
                phases.push(phase);
                return phase === "repair" ? JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [
                    { title: "镜1", action: "刀客推门", shotSize: "中景", seconds: 3 },
                ] }] }) : '{"title":"镜1","bad":';
            } };
        await pipeline.runLayeredStoryboard(args);
        assert.deepEqual(phases, ["storyboard", "repair"]);
        phases.length = 0;
        await assert.rejects(() => pipeline.runLayeredStoryboard({ ...args, episodeId: "no-structure",
            generateStoryboard: async (_prompt: string, phase: string) => { phases.push(phase); return "没有分镜的散文"; } }), /STORYBOARD_DEMAND_INVALID/);
        assert.deepEqual(phases, ["storyboard"]);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a padded first batch without later source evidence never suppresses the remaining batch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-padded-receipt-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    try {
        const testInput = { ...input, chapterBody: ["刀客推开山神庙大门".repeat(45), "少年走到镇上查看钟楼".repeat(60)].join("\n") };
        const batches = buildStoryboardBatches(testInput);
        const total = batches.reduce((n, batch) => n + batch.expectedShots, 0);
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        let calls = 0;
        await pipeline.runLayeredStoryboard({ input: testInput, dramaId: "d", episodeId: "ep-padded", allowExpand: false,
            generateStoryboard: async () => {
                calls++;
                return JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: Array.from({ length: calls === 1 ? total : 1 }, (_, n) =>
                    ({ title: "镜" + calls + "-" + n, action: calls === 1 ? "刀客推门" : "少年走到镇上查看钟楼", shotSize: "中景", seconds: 3 })) }] });
            } });
        assert.equal(calls, batches.length);
        assert.notEqual(store.runtimeSetting<any>("storyboard.layers.receipt.ep-padded").fullEpisodeReply, true);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("episode-owned source batching repairs only the omitted batch, and resumes verified receipts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-source-receipt-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    let store = new PipelineStore(file);
    try {
        const first = "老张逐页翻开书本，老张检查每个页码。".repeat(24);
        const tail = "老张收起书本。老赵数着条款里的比例，也眉开眼笑。";
        const originalSource = first + tail;
        const testInput: LayeredInput = { chapterTitle: "第 1 集", chapterBody: "只有老张的动作。",
            originalSource, characterRefs: [{ id: "A", name: "老张" }, { id: "B", name: "老赵" }], environments: [{ id: ENV, name: "山神庙" }] };
        const batches = buildStoryboardBatches(testInput);
        assert.ok(batches.length > 1);
        assert.ok(batches.at(-1)!.bodyText.includes("老赵"));
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        const phases: Array<{ phase: string; index: number }> = [];
        let currentIndex = 0;
        let allowRepair = false;
        const reply = (quote: string, ids: string[]) => JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [
            { title: "本镜反应", action: quote, sourceQuote: quote, character_ids: ids, offscreen_character_ids: [], prop_ids: [], seconds: 4 },
        ] }] });
        const args = {
            input: testInput, dramaId: "d", episodeId: "ep-source", allowExpand: false, modelKey: "mock",
            generateStoryboard: async (prompt: string, phase: string) => {
                if (phase === "storyboard") {
                    const match = /本批原文·位置 (\d+)–(\d+)/.exec(prompt);
                    currentIndex = batches.findIndex(batch => batch.originalSpan?.start === Number(match?.[1]));
                    assert.ok(currentIndex >= 0);
                }
                phases.push({ phase, index: currentIndex });
                const batch = batches[currentIndex];
                if (currentIndex !== batches.length - 1) return reply(batch.bodyText.trim(), ["A"]);
                if (phase === "repair" && allowRepair) {
                    assert.match(prompt, /只补本批已定位的漏项/);
                    assert.match(prompt, /老赵数着条款里的比例/);
                    return reply(batch.bodyText.trim(), ["A", "B"]);
                }
                return reply(batch.bodyText.split("老赵")[0].trim(), ["A"]);
            },
        };
        await assert.rejects(() => pipeline.runLayeredStoryboard(args), /STORYBOARD_DEMAND_INVALID.*STORYBOARD_SOURCE_COVERAGE.*老赵/);
        assert.deepEqual(phases.map(row => row.phase), [...batches.map(() => "storyboard"), "repair"]);
        assert.equal(store.runtimeSetting<any>("storyboard.layers.receipt.ep-source").replies.length, batches.length - 1);
        store.close();
        store = new PipelineStore(file);
        pipeline.store = store;
        allowRepair = true;
        phases.length = 0;
        const result = await pipeline.runLayeredStoryboard(args);
        assert.deepEqual(phases, [{ phase: "storyboard", index: batches.length - 1 }, { phase: "repair", index: batches.length - 1 }]);
        assert.deepEqual(result.scenes.at(-1).beats.at(-1).characterIds, ["A", "B"]);
        assert.equal(result.sourceDiagnostics.length, 0);
        phases.length = 0;
        await pipeline.runLayeredStoryboard(args);
        assert.equal(phases.length, 0);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("opt-in semantic audit uses existing decision receipts and local shot patch; default disabled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-semantic-"));
    const file = path.join(dir, "test.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    let store = new PipelineStore(file);
    try {
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        const testInput: LayeredInput = { chapterTitle: "第 1 集", chapterBody: "摘要",
            originalSource: "老张逐页翻开书本。老赵数着条款里的比例，也眉开眼笑。",
            characterRefs: [{ id: "A", name: "老张" }, { id: "B", name: "老赵" }], environments: [{ id: ENV, name: "会议室" }] };
        const calls: string[] = [];
        store.saveRuntimeSetting("storyboard.layers.expand.inline", true);
        const args = { input: testInput, dramaId: "d", episodeId: "ep-semantic", allowExpand: true,
            generateStoryboard: async (prompt: string) => {
                if (prompt.includes("【独立原文语义核对】")) {
                    calls.push("audit");
                    return JSON.stringify({ shots: [{ index: 0, status: "covered" }, { index: 1, status: "omission",
                        evidence: "老赵数着条款里的比例，也眉开眼笑", missingAction: "老赵数着条款里的比例，眉开眼笑", visible: ["B"], offscreen: [], props: [] }] });
                }
                if (prompt.includes("分镜画面执行师")) {
                    const patched = prompt.includes("老赵数着条款里的比例");
                    calls.push(patched ? "expand-patched" : "expand");
                    return JSON.stringify({ beats: (patched ? [1] : [0, 1]).map(index => ({
                        index, imagePrompt: patched ? "老赵的起幅" : `旧起幅${index}`, videoPrompt: "动作时序",
                    })) });
                }
                calls.push("decision");
                return JSON.stringify({ scenes: [{ sceneName: "会议室", beats: [
                    { title: "翻书", action: "老张翻书", sourceQuote: "老张逐页翻开书本。", character_ids: ["A"], offscreen_character_ids: [], prop_ids: [], seconds: 4 },
                    { title: "反应", action: "老张坐在桌旁", sourceQuote: "老赵数着条款里的比例，也眉开眼笑。", character_ids: ["A"], offscreen_character_ids: [], prop_ids: [], seconds: 5 },
                ] }] });
            } };
        const original = await pipeline.runLayeredStoryboard(args);
        assert.deepEqual(calls, ["decision", "expand"]);
        assert.equal(original.semanticAudit.status, "not_requested");
        assert.equal(original.sourceDiagnostics.length, 1);
        store.saveRuntimeSetting("storyboard.layers.semanticAudit.enabled", true);
        const audited = await pipeline.runLayeredStoryboard(args);
        assert.deepEqual(calls, ["decision", "expand", "audit", "expand-patched"]);
        assert.equal(audited.semanticAudit.status, "repair_applied_unverified");
        assert.deepEqual(audited.scenes[0].beats[0], original.scenes[0].beats[0]);
        assert.deepEqual(audited.scenes[0].beats[1].characterIds, ["A", "B"]);
        assert.equal(audited.scenes[0].beats[1].imagePrompt, "老赵的起幅");
        assert.equal(audited.sourceDiagnostics.length, 0);
        store.close(); store = new PipelineStore(file); pipeline.store = store;
        assert.deepEqual(await pipeline.runLayeredStoryboard(args), audited);
        assert.deepEqual(calls, ["decision", "expand", "audit", "expand-patched"]);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test("changing storyboard model preserves prior paid receipt and restores it without another text call", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyboard-receipt-history-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);
    try {
        const pipeline = Object.create(DramaPipeline.prototype) as any;
        pipeline.store = store;
        let calls = 0;
        const args = { input: { ...input, chapterBody: "一段正文" }, dramaId: "d", episodeId: "ep-history", allowExpand: false,
            generateStoryboard: async () => { calls++; return JSON.stringify({ scenes: [{ sceneName: "山神庙", beats: [{ title: "镜", action: "刀客推门", shotSize: "中景", seconds: 3 }] }] }); } };
        await pipeline.runLayeredStoryboard({ ...args, primaryModel: "model-a" });
        const key = "storyboard.layers.receipt.ep-history";
        const first = store.runtimeSetting<any>(key);
        await pipeline.runLayeredStoryboard({ ...args, primaryModel: "model-b" });
        assert.equal(calls, 2);
        assert.deepEqual(store.runtimeSetting(`${key}.history.${first.digest}`), first);
        await pipeline.runLayeredStoryboard({ ...args, primaryModel: "model-a" });
        assert.equal(calls, 2, "原输入与模型完全一致，应从历史回执恢复，不能重复花费");
        assert.deepEqual(store.runtimeSetting<any>(key).digest, first.digest);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

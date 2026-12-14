// 回归：剧本提示词必须以原文为唯一权威，且单章超限拒绝、台词核对能报缺失。
import assert from "node:assert/strict";
import {
    assertEpisodeSourceWithinLimit,
    buildEpisodeScriptPrompt,
    checkDialogueCompleteness,
} from "./outline-proposal.ts";

// ── 1. 提示词：全剧大纲不得注入；原文放最后；旧梗概只作参考 ──
const prompt = buildEpisodeScriptPrompt({
    episodeNumber: 4,
    title: "第 4 集",
    synopsis: "陆沉开启破妄神瞳看穿水府禁制，慕璃濒死契约入册《万妖姬录》，索要出战报酬。",
    outline: "第一篇章节拍4：慕璃为护住财宝全力出手；节拍5：慕璃濒死接受契约入册；节拍6：沉金海窟开启，慕璃索要出战报酬。",
    source: "△幽绿的澜河河底。陆沉道：“既知罪，便将龙宫财宝还于百姓。”",
});
assert.ok(!prompt.includes("全剧故事线"), "提示词不得注入全剧故事线");
assert.ok(!prompt.includes("沉金海窟开启"), "提示词不得带入大纲节拍内容");
const originalAt = prompt.indexOf("本集原文（唯一权威");
assert.ok(originalAt > prompt.indexOf("本集简介"), "原文必须排在简介之后（放最后）");
assert.ok(prompt.includes("与原文冲突时以原文为准"), "旧梗概必须标注仅供参考");
assert.ok(prompt.includes("既知罪"), "原文正文必须在提示词里");

// 无简介时缺省写「以原文为准」
const noSynopsis = buildEpisodeScriptPrompt({
    episodeNumber: 4, title: "", synopsis: "", source: "△河底。陆沉道：“归还财宝。”",
});
assert.ok(noSynopsis.includes("以原文为准"), "无梗概时缺省值应为「以原文为准」");

// ── 2. 单章字数护栏：超 12000 拒绝，不截断 ──
assert.throws(
    () => assertEpisodeSourceWithinLimit("字".repeat(12_001)),
    /单章不超过 12000 字/,
    "单章超限必须拒绝",
);
assert.doesNotThrow(() => assertEpisodeSourceWithinLimit("字".repeat(12_000)), "恰好 12000 字不拒绝");

// ── 3. 台词逐句核对：原文台词缺失必须报出 ──
const source = "△河底。陆沉道：“既知罪，便将龙宫财宝还于百姓。”慕璃道：“我去，我去！”";
const producedWithout = "场1｜内景·龙宫内库｜夜｜陆沉、慕璃｜慕璃全力出手与陆沉激战。";
const missing = checkDialogueCompleteness(source, producedWithout);
assert.equal(missing.expected, 2, "原文应有 2 句引号台词");
assert.deepEqual(missing.missing, [
    "既知罪，便将龙宫财宝还于百姓。",
    "我去，我去！",
], "核对必须报出全部缺失台词（原文优先：产出里的内库激战是编造，不进核对）");

const complete = checkDialogueCompleteness(source, "场1｜内景·河底｜夜｜陆沉｜陆沉道：“既知罪，便将龙宫财宝还于百姓。”慕璃道：“我去，我去！”");
assert.deepEqual(complete.missing, [], "台词齐全时不应误报缺失");

// ── 4. 真实失败：产出把原文台词改写成近义句 → 核对必须报出原句缺失（逐字比对，不是关键词命中）──
// 原文每个关键词（龙宫/财宝/百姓）产出里都有，但整句被改写；关键词命中式核对会漏报，逐字核对必须报。
const paraphrased = "场1｜内景·龙宫内库｜夜｜陆沉｜陆沉厉声道：“把财宝还给百姓吧。”";
const rewritten = checkDialogueCompleteness(source, paraphrased);
assert.deepEqual(rewritten.missing, [
    "既知罪，便将龙宫财宝还于百姓。",
    "我去，我去！",
], "近义改写不是原文台词，核对必须报出原句缺失（证明逐字比对而非关键词命中）");

console.log("script-source regression tests passed");

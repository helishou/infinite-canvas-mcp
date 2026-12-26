import type { Stores } from "../stores/types.js";
import { requestOpenAiText, resolveTextProvider } from "../canvas/text-dispatcher.js";
import { CHAPTER_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import { missingDialogue, quotedSourceLines } from "./shot-dialogue-backfill.js";
import type { DramaProductionPlan } from "@basketikun/canvas-agent/drama/production-contract";

/**
 * 剧目大纲的六步生成：一步一次调用，产出可直接落进 productionPlan 的纯文本。
 *
 * 步骤顺序与画布「大纲」分区的六段一致，也与 canvas-video-production-sop 的
 * references/production-stage-order.md 里 ①剧情设计 的判据对齐：
 * 分集目录 → 角色 → 时空背景 → 故事线 → 三幕和节奏 → 结局与卡点。
 *
 * 这里只产出文本；写入哪一段、要不要覆盖，由前端确认框决定，后端不改任何真值。
 */
export const dramaOutlineSteps = ["episodes", "characters", "worldContext", "storyline", "threeActs", "ending"] as const;
export type DramaOutlineStep = (typeof dramaOutlineSteps)[number];

type StepSpec = { title: string; goal: string; shape: string; context: (plan: Partial<DramaProductionPlan>, outline: string) => string };

const SOURCE_LIMIT = 12000;

/** 单章原文上限（对齐影策 ScriptSourceChapterRunes=12000）：超限直接拒绝，不截断——截断会吞台词。 */
export const MAX_EPISODE_SOURCE_CHARS = CHAPTER_SOURCE_CHARS;

export function assertEpisodeSourceWithinLimit(source: string, label = "本集原文") {
    const chars = String(source || "").length;
    if (chars > MAX_EPISODE_SOURCE_CHARS) {
        throw new Error(`${label} ${chars} 字，单章不超过 ${MAX_EPISODE_SOURCE_CHARS} 字，请拆成多集/多章分别改编（超限会被拒绝，不会截断，以免台词被吞）`);
    }
}

/**
 * 产出台词逐句核对：从原文引号内提取应有台词，与产出文本逐句比对（复用 shot-dialogue-backfill 的
 * quotedSourceLines/missingDialogue，与前端核查、拆镜回填同源）。只回显缺失，不阻断——
 * 分场大纲按口径不写对白时仍可能整段缺失，但必须让用户看到缺了哪些台词。
 */
export function checkDialogueCompleteness(source: string, produced: string): { expected: number; missing: string[] } {
    const expectedLines = quotedSourceLines(String(source || ""));
    if (!expectedLines.length) return { expected: 0, missing: [] };
    return { expected: expectedLines.length, missing: missingDialogue(expectedLines, [String(produced || "")]) };
}

/** 原剧本过长时保留头尾：开头给设定，结尾给终局，避免把上下文挤爆。 */
export function trimSource(source: string, limit = SOURCE_LIMIT) {
    const text = String(source || "").trim();
    if (text.length <= limit) return text;
    const head = text.slice(0, Math.floor(limit * 0.7));
    const tail = text.slice(-Math.floor(limit * 0.25));
    return `${head}\n\n……（中间省略 ${text.length - head.length - tail.length} 字）……\n\n${tail}`;
}

const STEP_SPECS: Record<DramaOutlineStep, StepSpec> = {
    episodes: {
        title: "分集目录",
        goal: "把原剧本按短剧节奏拆成整集：每集有独立钩子、结尾留卡点，集与集之间因果相扣，不把一场戏劈成两集。",
        shape: "每行一集，格式：第N集｜标题（不超过 12 字）｜一句话简介（不超过 40 字，写清本集谁做了什么、卡在哪）",
        context: () => "",
    },
    characters: {
        title: "角色",
        goal: "只列原剧本里真正推动剧情的角色；每个角色写出他在故事里的功能与内在矛盾，不写外貌。",
        shape: "每行一个角色，格式：姓名｜定位（主角/对手/帮手…）｜欲望（他要什么）｜需要（他其实缺什么）｜误信（他错在哪）｜最后代价",
        context: () => "",
    },
    worldContext: {
        title: "时空背景",
        goal: "定下时代、地域、主要空间与这个世界独有的规则或限制；只写会影响画面和行动的事实。",
        shape: "纯文本，两到四句话：时代 / 地域 / 主要空间 / 规则限制",
        context: (plan) => plan.topic?.theme ? `已定选题：${plan.topic.theme}` : "",
    },
    storyline: {
        title: "故事线",
        goal: "写全剧故事线：A 主线给出因果骨架，B 关系线让主角的选择变难，C 世界暗线改变已知规则；三线在关键节点交汇。",
        shape: "纯文本，一段到底也可以，但必须能看出 A/B/C 三条线各自推进与交汇点",
        context: (plan, outline) => outline ? `当前已有故事线（可在其基础上改写）：\n${outline}` : "",
    },
    threeActs: {
        title: "三幕和节奏",
        goal: "把全剧分成三幕并标出节奏：第一幕建置与失控，第二幕对抗与代价升级，第三幕决断与终局。",
        shape: "恰好三行，每行格式：第一幕｜…… 第二幕｜…… 第三幕｜……（每行不超过 120 字）",
        context: (plan, outline) => outline ? `故事线：\n${outline}` : "",
    },
    ending: {
        title: "结局与卡点",
        goal: "写终局必须发生的那件事，以及每集卡点停在哪里；结局要兑现前面的伏笔，不靠旁白解释。",
        shape: "纯文本：“终局：……”一句，“卡点规则：……”一到两句",
        context: (plan, outline) => [
            outline ? `故事线：\n${outline}` : "",
            plan.outlineDetail?.threeActs?.length ? `三幕：${plan.outlineDetail.threeActs.filter(Boolean).join(" / ")}` : "",
        ].filter(Boolean).join("\n\n"),
    },
};

export function dramaOutlineStepSpec(step: DramaOutlineStep) {
    return STEP_SPECS[step];
}

const SYSTEM_PROMPT = [
    "你是短剧编剧，负责把原剧本提炼成可执行的大纲。",
    "只输出要求的内容本身：不要客套话、不要解释你的思路、不要 Markdown 标题、不要重复题目。",
    "人物、地点、事件必须来自原剧本或已定选题，不得新增原作没有的设定；信息不足时按最保守的写法留白，不要编造。",
    "全部用中文。",
    "禁止把思考过程写进回复：不要英文草稿、不要自我纠正、不要开场白，只输出最终的中文正文。",
].join("\n");

export function buildOutlinePrompt(input: { step: DramaOutlineStep; source: string; plan: Partial<DramaProductionPlan>; outline: string; name?: string; instruction?: string }) {
    const spec = STEP_SPECS[input.step];
    const parts = [
        `本步任务：${spec.title}`,
        `目标：${spec.goal}`,
        `输出格式：${spec.shape}`,
    ];
    // 每一步都带上剧名、已有大纲和已定选段：老剧目常常没有原剧本，只能靠这些事实。
    const common = [
        input.name ? `剧目：${input.name}` : "",
        input.outline ? `现有大纲/故事线：\n${input.outline}` : "",
        input.plan.topic?.theme ? `选题：${input.plan.topic.theme}${input.plan.topic.logline ? `｜${input.plan.topic.logline}` : ""}` : "",
        input.plan.outlineDetail?.worldContext ? `已写时空背景：${input.plan.outlineDetail.worldContext}` : "",
        input.plan.outlineDetail?.threeActs?.filter(Boolean).length ? `已写三幕：${input.plan.outlineDetail.threeActs.filter(Boolean).join(" / ")}` : "",
        input.plan.outlineDetail?.ending ? `已写结局与卡点：${input.plan.outlineDetail.ending}` : "",
    ].filter(Boolean).join("\n");
    if (common) parts.push(`已知信息：\n${common}`);
    const context = spec.context(input.plan, input.outline);
    if (context) parts.push(`本步补充：\n${context}`);
    if (input.instruction?.trim()) parts.push(`用户补充要求：${input.instruction.trim()}`);
    const source = trimSource(input.source);
    parts.push(source ? `原剧本：\n${source}` : "原剧本：尚未提供（按已知信息尽力完成，以已有大纲/选题为准）");
    return parts.join("\n\n");
}

export function resolveOutlineModel(aiConfig: unknown, override?: string) {
    const config = aiConfig && typeof aiConfig === "object" && !Array.isArray(aiConfig) ? aiConfig as Record<string, unknown> : {};
    return String(override || config.textModel || config.model || "").trim();
}

/**
 * 剧目文字步骤的模型：按步骤推进——步骤里显式选的模型优先；没选时导演引擎当前渠道模型
 * （hermes/codex）作为默认，这样分镜/提示词这类导演步骤默认走 Hermes；最后才用全局 textModel。
 */
export function resolveDramaTextModel(aiConfig: unknown, frontendSettings: unknown, override?: string) {
    const settings = frontendSettings && typeof frontendSettings === "object" && !Array.isArray(frontendSettings)
        ? frontendSettings as Record<string, unknown> : {};
    const engine = String(settings.agentEngine || "").trim();
    const byEngine = settings.agentModelByEngine && typeof settings.agentModelByEngine === "object"
        ? settings.agentModelByEngine as Record<string, unknown> : {};
    const engineModel = engine === "hermes" || engine === "codex" ? String(byEngine[engine] || "").trim() : "";
    return String(override || "").trim()
        || engineModel
        || String(settings.agentModel || "").trim()
        || resolveOutlineModel(aiConfig);
}

export async function proposeDramaOutlineStep(
    stores: Pick<Stores, "settings">,
    input: { step: DramaOutlineStep; source: string; plan: Partial<DramaProductionPlan>; outline: string; name?: string; model?: string; instruction?: string; signal?: AbortSignal },
) {
    const aiConfig = stores.settings.get("ai.config");
    const model = resolveOutlineModel(aiConfig, input.model);
    if (!model) throw new Error("请先在设置里为「文本模型」选择一个模型，或在剧目录制里指定大纲模型");
    // 没有原剧本也没有大纲时，模型只能编出「待补」；与其产出废稿，不如先让人把输入补上。
    if (!trimSource(input.source) && !String(input.outline || "").trim()) throw new Error("先把「原剧本」或「故事大纲」填上，再来生成这一步");
    const provider = resolveTextProvider(aiConfig, model, { systemPrompt: SYSTEM_PROMPT, reasoningEffort: "auto" });
    const raw = await requestOpenAiText(provider, buildOutlinePrompt(input), [], input.signal);
    const text = String(raw || "").replace(/^```[a-zA-Z]*\n?/, "").replace(/```$/, "").trim();
    if (!text) throw new Error("模型返回了空内容");
    return { text, model };
}

const EPISODE_SYSTEM_PROMPT = [
    "你是短剧编剧，负责把本集原文落成单集的剧本大纲（分场），并给出本集的开场钩子与结尾悬念。",
    "原文优先：本集原文是唯一权威。原文里的每一句台词都必须逐字保留并按原顺序出现，不得改写、润色、缩写、合并或删除，也不得编造原文没有的台词。",
    "先输出一段「本集梗概」：用自然语言把这一集的来龙去脉讲清楚（谁、为什么、经过、结果），100-200 字，是一段连贯的话，不是分场、不要列表、不要场次编号。梗概只能概括原文已经写出的内容；原文没有的剧情（包括其他章节的情节）不得写进梗概或分场。",
    "再输出场次行：每行一场。不要客套话、不要解释思路、不要 Markdown 标题、不要写对白和镜头。",
    "人物、地点、事件必须来自本集原文；本集简介与设定只供参考，与原文冲突时以原文为准；信息不足就少写几场，不要编。",
    "卡点必须紧扣本集剧情：开场钩子是抓人开场的那一瞬，结尾悬念是逼人追下一集的卡点，各一句、20 字内。",
    "全部用中文。",
    "禁止把思考过程写进回复：不要英文草稿、不要自我纠正、不要开场白，只输出最终的中文正文。",
].join("\n");

/**
 * 单集剧本大纲：一场一行，格式与制作稿的场次口径一致（场次｜内外·地点｜日/夜｜人物｜事件）。
 * previousTail 传上一集的最后一场，保证集间承接不跳。
 */
export function buildEpisodeScriptPrompt(input: {
    episodeNumber: number;
    title: string;
    synopsis: string;
    /** 全剧故事线：已不再注入剧本提示词（只会把别集剧情带进本集），保留入参仅兼容调用方。 */
    outline?: string;
    worldContext?: string;
    threeActs?: readonly string[];
    ending?: string;
    source: string;
    previousTail?: string;
    instruction?: string;
}) {
    const parts = [
        `本集任务：第 ${input.episodeNumber} 集${input.title ? `《${input.title}》` : ""}的剧本大纲（分场）`,
        "输出格式（严格按顺序）：",
        "1) 第一行写「本集梗概：」后接一段自然语言梗概（100-200字，谁/为什么/经过/结果，连贯成段，不要场次编号或列表）。",
        "2) 之后每行一场：场N｜内景/外景·地点｜日/夜｜出场人物｜这一场发生什么（一句因果，写清本场钩子）",
        "3) 分场行写完后另起两段，格式严格为「开场钩子：……」和「结尾悬念：……」（各一句、20 字内），不要加序号或项目符号",
    ];
    // 旧梗概只作参考，不当权威输入；与原文冲突时以原文为准（影策 ScriptPrompt 同口径）。
    parts.push(input.synopsis.trim()
        ? `本集简介（仅供参考，与原文冲突时以原文为准）：${input.synopsis.trim()}`
        : "本集简介：尚未提供，以原文为准");
    if (input.worldContext?.trim()) parts.push(`时空背景：${input.worldContext.trim()}`);
    if (input.threeActs?.filter(Boolean).length) parts.push(`三幕：${input.threeActs.filter(Boolean).join(" / ")}`);
    if (input.ending?.trim()) parts.push(`结局与卡点：${input.ending.trim()}`);
    if (input.previousTail?.trim()) parts.push(`上一集最后一场（用于承接，不得覆盖本集原文）：\n${input.previousTail.trim()}`);
    if (input.instruction?.trim()) parts.push(`用户补充要求：${input.instruction.trim()}`);
    const source = trimSource(input.source);
    parts.push(source
        ? `本集原文（唯一权威，放在最后）：\n${source}`
        : "本集原文：尚未提供（以本集简介与设定为准，不得编造原文没有的剧情）");
    return parts.join("\n\n");
}

/**
 * 从分场文本中抽出开场钩子/结尾悬念两行，并把这两行从正文里剥离。
 * 两行都可缺省：没有的段落返回空字符串，正文原样保留，不抛错。
 */
export function parseEpisodeScriptBeats(text: string): { text: string; hook: string; cliffhanger: string; synopsis: string } {
    let hook = "", cliffhanger = "", synopsis = "", matched = false;
    const lines = String(text || "").split("\n");
    const kept = lines.filter((line) => {
        const opening = line.match(/^\s*开场钩子[:：]\s*(.*?)\s*$/);
        if (opening) { hook = String(opening[1] || "").trim().slice(0, 500); matched = true; return false; }
        const closing = line.match(/^\s*结尾悬念[:：]\s*(.*?)\s*$/);
        if (closing) { cliffhanger = String(closing[1] || "").trim().slice(0, 500); matched = true; return false; }
        return true;
    });
    // 本集梗概：抽成独立字段 s，并把「本集梗概：」那一整行从正文剥离。
    const keptText = kept.join("\n").trim();
    const synopsisLines = keptText.split("\n");
    const synopsisIdx = synopsisLines.findIndex(line => /^\s*本集梗概[:：]/.test(line));
    if (synopsisIdx >= 0) {
        synopsis = synopsisLines[synopsisIdx].replace(/^\s*本集梗概[:：]\s*/, "").trim();
        synopsisLines.splice(synopsisIdx, 1);
    }
    const bodyText = synopsisLines.join("\n").trim();
    return { text: matched ? bodyText : bodyText || String(text || "").trim(), hook, cliffhanger, synopsis };
}

export async function proposeEpisodeScript(
    stores: Pick<Stores, "settings">,
    input: { episodeNumber: number; title: string; synopsis: string; outline?: string; worldContext?: string; threeActs?: readonly string[]; ending?: string; source: string; previousTail?: string; model?: string; instruction?: string; reasoningEffort?: string; signal?: AbortSignal; onProvider?: (qualifiedModel: string) => void },
) {
    const aiConfig = stores.settings.get("ai.config");
    const model = resolveOutlineModel(aiConfig, input.model);
    if (!model) throw new Error("请先在设置里为「文本模型」选择一个模型，或在剧目规划里指定大纲模型");
    if (!input.synopsis.trim() && !trimSource(input.source)) throw new Error("先写好本集简介或原文，再来生成分场");
    // 单章超限直接拒绝：不能静默截断原文，否则台词会被吞掉（与入口护栏同一阈值）。
    assertEpisodeSourceWithinLimit(input.source, `第 ${input.episodeNumber} 集原文`);
    const provider = resolveTextProvider(aiConfig, model, { systemPrompt: EPISODE_SYSTEM_PROMPT, reasoningEffort: input.reasoningEffort || "auto" });
    input.onProvider?.(provider.id);
    const raw = await requestOpenAiText(provider, buildEpisodeScriptPrompt(input), [], input.signal);
    const cleaned = String(raw || "").replace(/^```[a-zA-Z]*\n?/, "").replace(/```$/, "").trim();
    if (!cleaned) throw new Error("模型返回了空内容");
    const beats = parseEpisodeScriptBeats(cleaned);
    if (!beats.text) throw new Error("模型返回了空内容");
    // 产出台词逐句核对（回显缺失，不阻断）：分场文本与梗概拼起来比对原文引号台词。
    const dialogueCheck = checkDialogueCompleteness(input.source, `${beats.synopsis}\n${beats.text}`);
    return { text: beats.text, model, qualifiedModel: provider.id, hook: beats.hook, cliffhanger: beats.cliffhanger, synopsis: beats.synopsis, dialogueCheck };
}

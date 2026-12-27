/**
 * 章节 → 单次提示词 → 结构化草案（纯函数，不发起模型调用）。
 *
 * 方案 A 的第二跳前半段：把一章正文包成一次调用能吃的 prompt，再把模型回包解析成
 * `planChapterStoryboard` 的入参。三件事都在这里做，且都可单测：
 * - `buildChapterDemandPrompt`：约束模型必须回一个 JSON，且 demand 里带
 *   `【场景：】/【时间：】/【镜头 N】` —— 因为后端 `importDemandScriptBlocks` 只认这几种标记切块；
 * - `parseChapterDemand`：容忍 ```json 围栏、前后闲聊、字段缺失，但拒绝「没有场次」这种空壳；
 * - `fallbackChapterDemand`：模型不可用或回包不可解析时的规则兜底，先让场次与镜头结构立起来。
 *
 * 这里不猜剧情：兜底只是把原文按段落搬进「镜头」占位，画面留给人工/下一轮补。
 */

import type { ChapterBeat, ChapterScenePlan } from "./chapter-storyboard.js";
import { ShotTarget, LineTarget, PacingRelaxed, DialogueStandard, pacingRuleFor, pacingRules } from "./pacing.js";

export type ChapterDemandDraft = {
    /** 写进分集 synopsis 的需求正文；必须含【场景：】【时间：】【镜头 N】标记。 */
    demand: string;
    scenes: ChapterScenePlan[];
};

export type ChapterDemandEnvironment = { id: string; name: string };
/** 结构化引用清单项（角色/道具/场景）；id 是注册表/资产卡的稳定 ID，name 仅给模型看。 */
export type ChapterDemandRef = { id: string; name: string };

export type ChapterDemandPromptInput = {
    chapterTitle: string;
    chapterBody: string;
    /** 已核验的时码表行数；普通小说不传。 */
    timedShotCount?: number;
    /**
     * 节奏档位（rapid/fast/standard/relaxed/slow，或中文档名）：决定拆镜提示词里的单镜时长带，
     * 与 planChapterStoryboard 的 ShotMs 硬夹共用同一套 pacingRules。不传按 relaxed（与拆镜默认一致）。
     */
    pacing?: string;
    /** 本集已登记的场景环境；模型只能从这里挑 environmentId。 */
    environments: ChapterDemandEnvironment[];
    /** 本集已登记角色（character_registry）；模型的 beat.character_ids 只能逐字复制这里的 id。 */
    characterRefs?: ChapterDemandRef[];
    /** 本集已登记道具（asset_cards 中 kind=prop）；模型的 beat.prop_ids 只能逐字复制这里的 id。 */
    propRefs?: ChapterDemandRef[];
    /** 场景引用清单；不传时场景段用 environments。 */
    sceneRefs?: ChapterDemandRef[];
    /** 单镜时长上限，用于提示模型别给过长镜头。 */
    maxShotSeconds?: number;
    /** 目标单集秒数；给出时用影策 ShotTarget/LineTarget 作为软参考写进提示词，不强制模型照搬。 */
    episodeSeconds?: number;
    /**
     * 视觉风格（影策 StylePrompt，如「写实电影感」）。注入提示词后，
     * 模型的构图与光线描述会朝这个方向收敛，不再各镜各写一套调性。
     */
    stylePrompt?: string;
    /**
     * 全剧统一的画面规则（影策 VisualRules）：色彩、光线、镜头语言、禁忌等。
     * 影策把它和风格一起注入拆分镜头 prompt，是跨集一致性的来源。
     */
    visualRules?: string;
    /** 本集开场钩子（影策 hook）：第一个镜头就要建立它。 */
    hook?: string;
    /** 本集结尾悬念（影策 cliffhanger）：最后一个镜头停在它上面。 */
    cliffhanger?: string;
    /** 本集场次与时间信息（影策 time/setting 提示），帮助模型分场。 */
    sceneHints?: string;
    /** 拆镜技能槽名（技能块与工具指令的显示名）。 */
    skillName?: string;
    /**
     * 技能正文：调用方已解析出全文时直接内联进提示词，不再让模型跑 skill_view 工具回合。
     * 静默会话（silent session）里工具回合实测会停摆到 ACP 看门狗上限（30 分钟零流式事件），
     * 而纯文本回合分钟级完成；正文已在手时多这一跳只是把正常生成拖死。
     */
    skillContent?: string;
};

const DEFAULT_MAX_SHOT_SECONDS = 5; // H3 单段上限 15 秒；单镜压到 5 秒，才能让一段装下 2–3 个镜头而不是一镜独占一段
/** 兜底切节拍时每段的字数，约等于一个镜头能承载的信息量。 */
const FALLBACK_BEAT_CHARS = 120;

export function buildChapterDemandPrompt(input: ChapterDemandPromptInput) {
    const maxShotSeconds = Math.max(1, Math.floor(input.maxShotSeconds ?? DEFAULT_MAX_SHOT_SECONDS));
    // 节奏档位 → 拆镜提示词的单镜时长带，与拆镜端的 ShotMs 硬夹同一张 pacingRules 表：
    // 调用方传中文档名（制作设置真值）时先归一成枚举；未传/非法值按 relaxed（拆镜默认，两端一致）——
    // 不能直接喂给 pacingRuleFor，它对非法值归一到 rapid，会与拆镜端 relaxed 默认分叉。
    const pacingEnum = ({ "极快": "rapid", "快": "fast", "标准": "standard", "舒缓": "relaxed", "慢": "slow" } as Record<string, string>)[String(input.pacing || "").trim()] || String(input.pacing || "").trim();
    const pacingBand = pacingRules[pacingEnum] ? pacingRuleFor(pacingEnum) : pacingRuleFor(PacingRelaxed);
    const pacingMinSec = pacingBand.minMs / 1000;
    const pacingMaxSec = pacingBand.maxMs / 1000;
    const pacingBandText = `节奏档位「${pacingBand.average}秒/镜」：每镜 seconds 控制在 ${pacingMinSec}–${pacingMaxSec} 秒（台词较长的镜可经拟合略超上限，但普通叙事/动作镜不要给到上限以上），平均约 ${pacingBand.average} 秒/镜，不要全切成同一个秒数。分镜规则（${pacingBand.label}）。`;
    const environments = input.environments.length
        ? input.environments.map(item => `- environmentId: "${item.id}"（场景名：${item.name}）`).join("\n")
        : "（本集还没有登记场景环境，请把 environmentId 留空并在 sceneName 里写场景名）";
    const refList = (refs: ChapterDemandRef[] | undefined, empty: string) => refs?.length
        ? refs.map(item => `- ${item.id}｜${item.name}`).join("\n")
        : empty;
    const characters = refList(input.characterRefs, "（本集还没有登记角色，所有 beat 的 character_ids 给空数组）");
    const props = refList(input.propRefs, "（本集还没有登记道具，所有 beat 的 prop_ids 给空数组）");
    const scenes = input.sceneRefs?.length
        ? input.sceneRefs.map(item => `- scene_id: "${item.id}"（场景名：${item.name}）`).join("\n")
        : environments;
    const numbered = !!input.timedShotCount;
    const skillName = String(input.skillName || "").trim();
    const skillContent = String(input.skillContent || "").trim();
    const systemLines = [
        "你是短剧分镜编剧。把给定章节改写成可拍摄的分镜草案，只输出一个 JSON 对象，不要解释、不要 Markdown 围栏。",
        "JSON 结构：",
        `{"demand":"字符串","scenes":[{"sceneKey":"英文短键","sceneName":"场景名","environmentId":"已登记环境 ID","beats":[{${numbered ? '"sourceShotNumber":原表镜号整数,' : ""}"title":"镜头小标题","action":"这一镜看得见的画面与人物动作因果链","shotSize":"特写/近景/中景/全景/远景","camera":"运镜（固定/推/拉/摇/跟/环绕，可空）","imagePrompt":"本镜起幅静止构图","videoPrompt":"本镜按时间顺序的动作与运镜（0-2 秒……，2-5 秒……）","seconds":数字,"dialogue":"台词（可空）","speaker":"说话人（有台词时必填）","sourceQuote":"对应的原文小句","character_ids":["角色ID数组"],"offscreen_character_ids":["仅画外发声角色ID"],"prop_ids":["道具ID数组"],"scene_id":"场景ID或空串"}]}]}`,
        "硬性要求：",
        numbered ? `1. 原文含有已排定时码的分镜表。每一行只生成一个 beat，严格按原镜号顺序逐一填写 sourceShotNumber，首镜为 1。seconds 抄录每行时长。总镜数：${input.timedShotCount}。`
            : `1. 每个 beat 的 seconds 是时长提示：${pacingBandText}单镜不要超过 ${maxShotSeconds} 秒：多个镜头合起来才构成一个剧情段，镜头过长会让整段只剩一个镜头。按剧情需要分配，不要所有镜头都用同一个秒数。`,
        numbered ? `3b. 禁止增删、调序、拆镜或并镜，包括长台词和多人对白。`
            : "3b. 单镜约 16 字是语速参考，不能按字数截断。长句沿句号、分号或自然停顿拆成连续 beat，不拆开词语、姓名、数字与单位。每镜写 speaker 和原文的连续片段，各自配独立的画面与景别。顺序拼回必须逐字等于整句，尤其保留停顿后的后半句和句尾。",
        "2. environmentId 只能填下面场景清单里 environmentId: 后面引号中的 ID 原值（只填 ID，不要带引号、场景名或「｜」）；清单为空时才允许留空串。",
        numbered ? `3. 只从本行台词列取第一句逐字对白及 speaker，多句由系统按原表完整写入；只有音效则留空。不要把简介、动作和提示词的引号当成台词。`
            : "3. 原文里每段引号内的对白都必须逐字提取到某个 beat 的 dialogue，并同时给出 speaker；这是硬要求，不是可选项。宁可把带对白的段落拆成独立镜头，也不要把台词省略或只写进 visual 叙述。",
        "3c. 旁白（画外音）默认不用，是稀有例外而非凑台词数的手段：只有原文明示由叙述者讲述、或承担时间跳跃/因果交代且画面无法表达的句子才可设旁白；绝不自动新增旁白、不用旁白复述画面或补充解说——无对白的镜头就静音。旁白只能逐字摘取原文已有叙述句、speaker 填「旁白」，不得自写或编造。特别注意：角色说的话、惊呼、系统提示、问答，无论多短，都是角色对白，必须用真实角色名作 speaker，禁止标成「旁白」；判断依据是这句话在原文里是谁说的，不是它像不像叙述。",
        "4. demand 是给人看的需求正文：【场景：X】与【时间：Y】各占一行（不要写在同一行），每个镜头用【镜头 N】单独起行，镜头正文原样叙述，不要写 JSON。",
        "5. 不要新增原文没有的人物关系；不要写音乐、字幕、转场特效。",
        "6. 每个 beat 的 character_ids / prop_ids / scene_id 用于自动绑定参考图：id 只能从下方对应清单里逐字复制，不得新编、不得改写、不得用名称代替 id；清单里没有就 character_ids/prop_ids 给空数组、scene_id 给空串；同一镜内按出场顺序去重，同一个 id 只写一次。",
        "6a. character_ids 只填画面中实际可见的全部角色；画外发声且不出镜的角色填 offscreen_character_ids。不得因为对白提到某人就把他算作出镜。",
        // 下面三条是分镜可拍性的硬要求：缺了它们，镜头只会剩一句结果陈述。
        // 影策靠结构分层防重复：action 只写本镜动作，环境/构图只在 imagePrompt 写且每场首次写一次。
        "7. 不要写 visual（画面描述）字段——影策分镜没有这一栏。画面/构图写在 imagePrompt，动作写在 action，两者分工不重复。禁止把「夜色笼罩…两侧黑林…湿滑石阶」这类整段环境在每镜重复写一遍：场景环境只在该场景首次出现的镜头 imagePrompt 写完整，同一场景后续镜头只写本镜新增/变化的部分；人物外貌/服装用角色名与参考图锚定，不要每镜复述。禁止写「神情坚定」「气氛紧张」这类不可拍的判断，改成可见表现（手指收紧、喉结动了一下、视线避开）。",
        // 影策 DramaShot 有 imagePrompt（起幅构图）与 videoPrompt（镜内时序）两栏，分工明确、不重复 action。
        "8. imagePrompt 写本镜第一帧的静止构图（人物站位与朝向、动作起始姿态、表情、构图、光线方向、环境陈设），40 字以上；同一场景后续镜头只写相对首镜的变化即可，不足 40 字也允许，不要为凑字数复述环境。videoPrompt 写本镜时长内按时间顺序发生的动作与运镜（如「0-2 秒……，2-5 秒……」），40 字以上。两者都不复制 action：action 是动作因果链，imagePrompt 是静帧构图，videoPrompt 是带时间码的时序。",
        "9. shotSize 必须按叙事需要明确给出特写/近景/中景/全景/远景之一，不得整集都用一个。交代空间用全景/远景，对话与情绪用近景/特写，动作交代用中景。sourceQuote 填本镜对应的原文一小句（逐字摘录，没有原文依据就留空）。",
        // 影策动作规范：action 与静态构图(visual/imagePrompt)分开写，写可见的身体动作因果链。
        // 之前 schema 有 action 字段但规则里没要求，模型普遍留空，导致段提示词只剩构图没有动作。
        "10. action 每镜必填，只写「本镜人物具体做的可见动作因果链」（预备→发力/接触→收势：如『崇良攥紧榜文、抬臂揭下、转身扛鞭迈步』），文戏写眼神/呼吸/肩颈/手部的细微动作，武戏写力量来源→轨迹→接触→受力→收势。**action 严禁写场景环境、构图、景别、光线、外貌**（那是 imagePrompt 的事），也不得以同一句环境开头（如每镜都写「夜色笼罩…两侧黑林…」）。禁止写『下定决心』『心中一凛』这类不可拍的心理判断，改成可见的肢体表现。",
        // 影策剧本页按「连续同名场次」分组（script-view.tsx groupScenes）；整章塞成一个场次就会只显示「场 1」。
        "11. scenes 必须真分场：按原文的地点/空间切换拆成多个 scenes 条目，每个条目写 sceneName（2–10 字地名/空间名，如『北县街市』『七绝山道』，不带『场 1』这类编号）；同一场次内连续推进的镜头放在同一条目的 beats 里，换地点/空间才另起一条目。一集至少拆出两个以上场次，严禁整章只给一个场次。",
    ];
    if (Number.isFinite(input.episodeSeconds) && (input.episodeSeconds ?? 0) > 0) {
        const targetSeconds = Number(input.episodeSeconds);
        systemLines.push(
            `7. 目标单集约 ${targetSeconds} 秒：影策估算约 ${ShotTarget(targetSeconds, PacingRelaxed)} 镜、${LineTarget(targetSeconds, DialogueStandard)} 条角色台词（不含旁白）。这是软参考，按剧情实际需要取舍；原文没几句对白就宁可少，不要靠新增旁白凑数。`,
        );
    }
    // 技能注入单点：正文已在手就内联（免工具回合），只有名字才留 skill_view 指令，都没有就不提技能。
    if (skillContent) {
        systemLines.push(
            `【分镜技能：${skillName || "镜头设计"}】\n按下面的方法写镜头（技能讲的是方法，最终输出结构一律以本提示词给定的 JSON schema 为准，不要改用技能里的字段名）：\n<skill>\n${skillContent}\n</skill>`,
        );
    } else if (skillName) {
        systemLines.push(
            `你可以调用工具。写镜头正文前，先调用 skill_view(name="${skillName}") 读取镜头规则（站位、文戏/动作戏镜头语法、过肩句式、一镜一事等），按其中的规则写镜头；需要具体技法（摄影机运动、景别、轴线、运镜动作）时，再按语义检索技能参考文件，只取所需条目化进镜头，不整文件引用。读完技能后再输出下面的 JSON。`,
        );
    }
    systemLines.push("角色清单：", characters);
    systemLines.push("道具清单：", props);
    systemLines.push("场景清单：", scenes);
    // 影策拆分镜头 prompt 的票面信息：风格与画面规则决定整集调性，钩子与悬念决定首尾镜头。
    const style = String(input.stylePrompt || "").trim();
    const visualRules = String(input.visualRules || "").trim();
    const hook = String(input.hook || "").trim();
    const cliffhanger = String(input.cliffhanger || "").trim();
    const sceneHints = String(input.sceneHints || "").trim();
    if (style || visualRules) {
        systemLines.push("视觉风格与画面规则（每一镜的构图、光线、色彩都要照此执行，不得各镜各写一套）：");
        if (style) systemLines.push(`- 视觉风格：${style}`);
        if (visualRules) systemLines.push(`- 画面规则：${visualRules}`);
    }
    if (hook) systemLines.push(`开场钩子（第一个镜头就要把它建立起来）：${hook}`);
    if (cliffhanger) systemLines.push(`结尾悬念（最后一个镜头停在它上面，不要提前解决）：${cliffhanger}`);
    if (sceneHints) systemLines.push(`场次与时间提示：${sceneHints}`);
    const system = systemLines.join("\n");
    const user = [
        `章节标题：${input.chapterTitle}`,
        "章节正文：",
        input.chapterBody,
    ].join("\n");
    return { system, user };
}

/** 从模型回包里取出 JSON：容忍 ```json 围栏与前后闲聊。 */
/** 收集文本中所有「可能是一个完整 JSON 对象」的候选片段（围栏块 / 裸 {…} / 平衡括号扫描）。 */
function extractJsonCandidates(text: string): string[] {
    const out: string[] = [];
    const push = (value: string) => { const v = value.trim(); if (v.startsWith("{") && v.endsWith("}") && !out.includes(v)) out.push(v); };
    // 1) 所有 Markdown 围栏块
    const re = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) push(m[1]);
    // 2) 首个 { 到末尾 }（常见整段就是一个对象）
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start >= 0 && end > start) push(text.slice(start, end + 1));
    // 3) 对每个 "{" 起点单独做平衡扫描，收集所有可能的 {…} 对象。
    // 只扫顶层会被前置的坏 "{" 吞掉后面的好对象；逐起点扫描能覆盖好对象自己的 "{"。
    for (let start = 0; start < text.length; start++) {
        if (text[start] !== "{") continue;
        let depth = 0, inStr = false, esc = false, closed = -1;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') { inStr = true; continue; }
            if (ch === "{") depth++;
            else if (ch === "}") { depth--; if (depth === 0) { closed = i; break; } }
        }
        if (closed > start) push(text.slice(start, closed + 1));
    }
    return out;
}

/** 逐个候选 JSON.parse，返回第一个「对象且含 scenes 数组」的结果；都没有返回 null。 */
function parseDemandRecord(text: string): Record<string, unknown> | null {
    for (const candidate of extractJsonCandidates(text)) {
        try {
            const value = JSON.parse(candidate);
            if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>).scenes)) {
                return value as Record<string, unknown>;
            }
        } catch { /* 候选不是合法 JSON，试下一个 */ }
    }
    return null;
}

function asText(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}

/** 场景名 → 稳定环境 ID：同一场次名在任何一次拆镜都得到同一 ID，便于重复写回保持幂等。 */
function sceneKeyOf(name: string) {
    let hash = 5381;
    for (const char of name) hash = ((hash << 5) + hash + char.codePointAt(0)!) >>> 0;
    return hash.toString(36).padStart(7, "0").slice(0, 10);
}

export type ChapterDemandParseOptions = {
    environments?: ChapterDemandEnvironment[];
    /** 合法角色 ID 全集（character_registry.id）；给定时 beat.character_ids 仅保留命中项。 */
    allowedCharacterIds?: Set<string>;
    /** 合法道具资产 ID 全集（asset_cards.id, kind=prop）；给定时 beat.prop_ids 仅保留命中项。 */
    allowedPropIds?: Set<string>;
    /** 合法场景 ID 全集（environmentId）；给定时 beat.scene_id 非法则清空。 */
    allowedSceneIds?: Set<string>;
    /** ID→显示名清单：模型回显示名时解析成白名单内 ID，见 filterRefIds。 */
    characterRefs?: ChapterDemandRef[];
    propRefs?: ChapterDemandRef[];
    sceneRefs?: ChapterDemandRef[];
};

/** 单个值按显示名解析成白名单 ID；已是合法 ID 则原样返回，名字对不上返回空。 */
function byNameResolve(value: string, refs?: ChapterDemandRef[], allowed?: Set<string>): string {
    if (!value) return "";
    if (!allowed || allowed.has(value)) return value;
    const matches = new Set((refs || []).filter(ref => asText(ref.name) === value && asText(ref.id) && (!allowed || allowed.has(asText(ref.id)))).map(ref => asText(ref.id)));
    return matches.size === 1 ? [...matches][0] : "";
}

/**
 * 白名单过滤 + 保序去重：非法 id 丢弃，合法项按模型给出的顺序保留，重复项只留第一次。
 * allowed 未给定时不过滤（向后兼容老调用方）。
 */
function filterRefIds(value: unknown, allowed?: Set<string>, refs?: ChapterDemandRef[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    // 模型常回「显示名」而非逐字 ID；旧的纯白名单过滤会把名字全丢掉 → shot.characters 恒空 →
    // 段参考图派生拿不到角色/道具。这里在白名单内做 name→id 解析，仍绝不收编造项。
    const byName = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const ref of refs || []) {
        const name = asText(ref.name), id = asText(ref.id);
        if (name && id && (!allowed || allowed.has(id))) {
            if (byName.has(name) && byName.get(name) !== id) ambiguous.add(name);
            else byName.set(name, id);
        }
    }
    for (const raw of Array.isArray(value) ? value : []) {
        const given = asText(raw);
        const id = (allowed && given && !allowed.has(given)) ? (ambiguous.has(given) ? "" : byName.get(given) || "") : given;
        if (!id || seen.has(id) || (allowed && !allowed.has(id))) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

/**
 * 解析模型回包。结构性错误抛 `CHAPTER_DEMAND_*`，与制作台的报错风格一致。
 * `environments` 给定时会校验 environmentId 是否在清单内（模型最容易在这里瞎编）。
 * 结构化引用 id 同样走白名单：编造的 character_ids / prop_ids / scene_id 一律丢弃。
 */
/** Remove only commas before a closing container, outside quoted strings.
 * Parsing afterward is still strict, with no synthetic closing delimiters.
 */
export function normalizeChapterDemandTrailingCommas(text: string): string {
    let result = "", quoted = false, escaped = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted) {
            result += char;
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') quoted = false;
            continue;
        }
        if (char === '"') quoted = true;
        if (char === ",") {
            let next = i + 1;
            while (next < text.length && /\s/.test(text[next])) next++;
            if (text[next] === "}" || text[next] === "]") continue;
        }
        result += char;
    }
    return result;
}

/** Repair only missing presentation text in an otherwise complete storyboard.
 * This does not invent shots, alter dialogue, or relax the strict normal parser.
 */
export function restoreMissingChapterDemandText(text: string): string | null {
    const record = parseDemandRecord(String(text ?? ""));
    if (!record || asText(record.demand) || !Array.isArray(record.scenes) || !record.scenes.length) return null;
    const lines: string[] = [];
    let ordinal = 0;
    for (const item of record.scenes) {
        if (!item || typeof item !== "object") return null;
        const scene = item as Record<string, unknown>;
        const name = asText(scene.sceneName) || asText(scene.environmentId);
        if (!name || !Array.isArray(scene.beats) || !scene.beats.length) return null;
        lines.push(`【场景：${name}】`);
        for (const item of scene.beats) {
            if (!item || typeof item !== "object") return null;
            const beat = item as Record<string, unknown>;
            const visual = asText(beat.action) || asText(beat.visual);
            if (!visual) return null;
            const dialogue = asText(beat.dialogue), speaker = asText(beat.speaker);
            lines.push(`【镜头 ${++ordinal}】`, visual, ...(dialogue ? [`${speaker ? speaker + "：" : ""}${dialogue}`] : []));
        }
    }
    return JSON.stringify({ ...record, demand: lines.join("\n") });
}

export function parseChapterDemand(text: string, options: ChapterDemandParseOptions = {}): ChapterDemandDraft {
    const record = parseDemandRecord(String(text ?? ""));
    if (!record) throw new Error("CHAPTER_DEMAND_JSON: 回包里没有可解析的 scenes JSON 对象");
    const demand = asText(record.demand);
    if (!demand) throw new Error("CHAPTER_DEMAND_EMPTY: 缺少 demand 正文");
    const rawScenes = Array.isArray(record.scenes) ? record.scenes : [];
    if (!rawScenes.length) throw new Error("CHAPTER_DEMAND_SCENES: 没有场次");
    const allowed = new Set((options.environments || []).map(item => item.id));
    const scenes: ChapterScenePlan[] = rawScenes.map((item, index) => {
        const scene = item && typeof item === "object" ? item as Record<string, unknown> : {};
        let environmentId = asText(scene.environmentId);
        // 容错：模型可能把清单整行 "ID｜场景名" 照抄到 environmentId；取「｜」前的 ID 段。
        if (environmentId.includes("｜") && !allowed.has(environmentId)) environmentId = environmentId.split("｜")[0].trim();
        // 场次环境不是白名单死锁：已登记清单只保证「名字→ID」可对齐参考图，不是「只能拍这几个空间」。
        // 旧逻辑要求 environmentId 必须命中清单，而清单常常只有一条章节占位环境，
        // 结果模型只能写出一个场次，制作台剧本页永远显示「场 1」。这里改为：
        // 命中清单就用清单 ID；给了新名字就给一个由场景名派生的稳定环境 ID，让分场真正落库。
        if (!environmentId || (allowed.size && !allowed.has(environmentId))) {
            const sceneName = asText(scene.sceneName) || "";
            if (!sceneName) throw new Error(`CHAPTER_DEMAND_ENVIRONMENT: 第 ${index + 1} 个场次既没有已登记环境 ID 也没有 sceneName`);
            environmentId = environmentId && !allowed.size ? environmentId : `env-${sceneKeyOf(sceneName)}`;
        }
        const beats = (Array.isArray(scene.beats) ? scene.beats : []).map((beat, beatIndex) => {
            const row = beat && typeof beat === "object" ? beat as Record<string, unknown> : {};
            const seconds = Number(row.seconds);
            let rawSceneId = asText(row.scene_id);
            if (rawSceneId.includes("｜") && options.allowedSceneIds && !options.allowedSceneIds.has(rawSceneId)) rawSceneId = rawSceneId.split("｜")[0].trim();
            const sceneId = options.allowedSceneIds && rawSceneId && !options.allowedSceneIds.has(rawSceneId) ? "" : rawSceneId;
            return {
                // 一旦回填了镜号，非法值也要保留为不匹配，不能降级成无编号匹配。
                ...(row.sourceShotNumber !== undefined
                    ? { sourceShotNumber: Number.isSafeInteger(row.sourceShotNumber) ? Number(row.sourceShotNumber) : 0 }
                    : {}),
                title: asText(row.title) || `镜头 ${beatIndex + 1}`,
                visual: asText(row.visual),
                camera: asText(row.camera),
                seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 2,
                dialogue: asText(row.dialogue) || undefined,
                speaker: asText(row.speaker) || undefined,
                characterIds: filterRefIds(row.character_ids, options.allowedCharacterIds, options.characterRefs),
                ...(Array.isArray(row.offscreen_character_ids) ? { offscreenCharacterIds: filterRefIds(row.offscreen_character_ids, options.allowedCharacterIds, options.characterRefs) } : {}),
                propIds: filterRefIds(row.prop_ids, options.allowedPropIds, options.propRefs),
                sceneId: sceneId || byNameResolve(rawSceneId || asText(row.scene_id), options.sceneRefs, options.allowedSceneIds),
                // 分镜可拍性字段：模型给了就透传，缺了由 chapter-storyboard 按旧逻辑兜底。
                shotSize: asText(row.shotSize) || undefined,
                action: asText(row.action) || undefined,
                imagePrompt: asText(row.imagePrompt) || undefined,
                videoPrompt: asText(row.videoPrompt) || undefined,
                sourceQuote: asText(row.sourceQuote) || undefined,
            } satisfies ChapterBeat;
        // 影策的分镜没有「画面描述」这一栏：画面内容写在 action。visual 仍可接受（存量/其它模型），
        // 但只有 action 的 beat 不能因此被丢掉（旧逻辑 filter(beat.visual) 会把它们全删掉）。
        }).filter(beat => beat.visual || beat.action);
        if (!beats.length) throw new Error(`CHAPTER_DEMAND_BEATS: 第 ${index + 1} 个场次没有画面描述`);
        return {
            sceneKey: asText(scene.sceneKey) || `scene-${index + 1}`,
            sceneName: asText(scene.sceneName) || undefined,
            environmentId,
            beats,
        };
    });
    return { demand, scenes };
}

/**
 * 规则兜底：模型不可用 / 回包不可解析时，把章节按段落搬成镜头占位。
 * 只保证结构合法（有场次、有镜头、有 demand 标记），画面描述直接取原文，不加工。
 */
export function fallbackChapterDemand(input: {
    chapterTitle: string;
    chapterBody: string;
    environmentId: string;
    sceneName?: string;
    secondsPerBeat?: number;
    beatChars?: number;
}): ChapterDemandDraft {
    const environmentId = String(input.environmentId || "").trim();
    if (!environmentId) throw new Error("CHAPTER_DEMAND_ENVIRONMENT: 兜底需要场次环境 ID");
    const secondsPerBeat = Math.max(1, Number(input.secondsPerBeat) || 4);
    const beatChars = Math.max(40, Math.floor(input.beatChars ?? FALLBACK_BEAT_CHARS));
    const paragraphs = String(input.chapterBody || "").split(/\n{2,}|\n/).map(line => line.trim()).filter(Boolean);
    const beats: ChapterBeat[] = [];
    // 影策节奏：兜底也按剧情内容给时长 hint，不再一律 3 秒。含情绪/关键动作词的镜头给 6-7 秒长镜，其余 4 秒。
    const emotionalRe = /笑|泪|哭|望|回身|回首|坐|跪|睡|沉默|痴|惊|喜|怒|哀|惧|愣|怔|叹|犹豫|对视|抱|握|留|信|酒|哭诉|求/;
    const actionRe = /奔|冲|追|打|斗|战|刺|斩|逃|飞|跃|跌|倒|吞|袭|赶|挥|拔|射/;
    for (const paragraph of paragraphs) {
        for (let offset = 0; offset < paragraph.length; offset += beatChars) {
            const slice = paragraph.slice(offset, offset + beatChars).trim();
            if (!slice) continue;
            const hint = emotionalRe.test(slice) ? 7 : actionRe.test(slice) ? 4 : secondsPerBeat;
            // 兜底不猜引用：角色/道具留空，场景引用就是本场次环境 ID（不做 scene_registry.id 臆造）。
            beats.push({ title: `节拍 ${beats.length + 1}`, visual: slice, seconds: hint, characterIds: [], propIds: [], sceneId: environmentId });
        }
    }
    if (!beats.length) throw new Error("CHAPTER_DEMAND_BEATS: 章节正文为空，无法兜底");
    const sceneName = String(input.sceneName || "").trim() || "未指定场景";
    // 场景与时间各占一行：后端取场景名的正则是「场景[：:]\s*([^\r\n]+)」，
    // 挤在一行会把【时间：】一起吞进场次环境 ID。
    const demand = [
        `【场景：${sceneName}】`,
        "【时间：未指定】",
        ...beats.map((beat, index) => `【镜头 ${index + 1}】\n${beat.visual}`),
    ].join("\n");
    return {
        demand,
        scenes: [{ sceneKey: "fallback", sceneName, environmentId, beats }],
    };
}

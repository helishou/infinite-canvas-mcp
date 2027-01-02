/**
 * 分层拆镜：把一次整集 JSON 拆成「确定性预处理 → 小 JSON 语义决策 → 按需画面扩写 → 程序装配」。
 *
 * 设计依据（全部读源码确认，不猜）：
 * - 现状 buildChapterDemandPrompt 一次要求 14 字段/镜 + demand 正文 + 每镜三栏 ≥40 字，
 *   弱模型在长输出中丢失 11 条硬约束，退化成散文或卡死；强模型则承担大量可程序化的输出。
 * - demand 正文、台词逐字校验、ID 白名单、时码对齐、场次连续合并本来就在后端确定性完成
 *   （restoreMissingChapterDemandText / restoreQuotedSpeech / alignTimedStoryboard / planChapterStoryboard），
 *   模型不该再为这些烧 token。
 * - 本模块只出纯函数与提示词，不发起模型调用、不写库；调度与回执在 pipeline.ts。
 */
import {
    normalizeChapterDemandTrailingCommas,
    parseChapterDemand,
    restoreMissingChapterDemandText,
    type ChapterDemandEnvironment,
    type ChapterDemandPromptInput,
    type ChapterDemandRef,
} from "@basketikun/canvas-agent/drama/chapter-demand";
import { createHash } from "node:crypto";
import type { ChapterBeat, ChapterScenePlan } from "@basketikun/canvas-agent/drama/chapter-storyboard";
import { assertSourceScopedReply, sourceSpans, validateSourceCoverage, type SourceSpan } from "./storyboard-source-coverage.js";

export type StoryboardBatch = {
    index: number;
    bodyText: string;
    sourceBlock: string;
    ruleLines: string;
    isFirst: boolean;
    isLast: boolean;
    expectedShots: number;
    /** Present only when the episode exclusively owns the full original text. */
    originalSpan?: SourceSpan;
};

export type ShotAnchor = {
    sceneName: string;
    environmentId: string;
    title: string;
    action: string;
    dialogue: string;
    imagePrompt: string;
};

export type DecisionReply = {
    batchIndex: number;
    raw: string;
    model: string;
    taskId?: string;
};

export type ExpansionTarget = {
    globalIndex: number;
    sceneIndex: number;
    sceneName: string;
    environmentId: string;
    title: string;
    action: string;
    shotSize: string;
    seconds: number;
    dialogue: string;
};

export type ExpansionItem = { index: number; imagePrompt: string; videoPrompt: string };

// 弱模型友好档：单批输出负载是可用性第一约束。
// L1 只决策 6 字段/镜、≤4 镜/批；ID/展示正文/台词逐字由后端确定性补齐。
const MAX_BATCH_CHARS = 360;
const MAX_BATCH_SHOTS = 4;
// L2 画面扩写是长文本输出，单批 ≤3 镜，避免弱模型在长回包里漏镜或卡死。
const MAX_EXPANSION_SHOTS = 3;

/** 复用 chapter-demand 的票面类型，后端已构造好全部真实值。 */
export type LayeredInput = ChapterDemandPromptInput & { ruleLines?: string; originalSource?: string };

function splitChapterBody(chapterBody: string): { bodyText: string; sourceBlock: string; ruleLines: string } {
    const raw = String(chapterBody || "");
    const markers = [
        /\n{0,2}【原始分镜表[·:：】]/,
        /\n{0,2}【小说原文[·:：】]/,
        /\n{0,2}【制作设置[·:：】]/,
    ];
    let cut = raw.length;
    for (const marker of markers) {
        const m = marker.exec(raw);
        if (m && m.index < cut) cut = m.index;
    }
    const bodyText = raw.slice(0, cut).trim();
    const tail = raw.slice(cut);
    const ruleMatch = /\n{0,2}【制作设置[·:：】][\s\S]*$/.exec(tail);
    const ruleLines = ruleMatch ? ruleMatch[0].trim() : "";
    const sourceStart = ruleMatch ? ruleMatch.index : tail.length;
    return { bodyText, sourceBlock: tail.slice(0, sourceStart).trim(), ruleLines };
}

function estimateShots(text: string): number {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return Math.max(1, Math.min(MAX_BATCH_SHOTS, Math.round(lines.length / 2) || 1));
}

/** 从原文块按出现顺序逐字提取引号台词（只认成对的中文/英文引号，绝不做改写）。 */
export function extractQuotedDialogue(sourceBlock: string): string[] {
    const raw = String(sourceBlock || "");
    const quotes = /[「“『"]([^」”』"\n]{2,300})[」”』"]/g;
    const out: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = quotes.exec(raw))) {
        const line = match[1].trim();
        if (line) out.push(line);
    }
    return out;
}

/** 短原文块原样保留绝不丢正文；超长原文块才截前 1200 字并附全部台词逐字清单。 */
export function compactSourceBlock(sourceBlock: string): string {
    const raw = String(sourceBlock || "").trim();
    if (!raw || raw.length <= 1200) return raw;
    const lines = extractQuotedDialogue(raw);
    return [raw.slice(0, 1200),
        lines.length ? ["【原文台词逐字真值源（按正文顺序，逐字抄到 dialogue，不得改写或遗漏）】",
            ...lines.map((line, index) => `${index + 1}. ${line}`)].join("\n") : ""].filter(Boolean).join("\n");
}

const normText = (value: string) => String(value || "").replace(/\s+/g, "");
/** 台词逐字核对忽略纯标点差异（模型常省句末句号），但补挂时仍写回含标点的原文。 */
const normSpeech = (value: string) => normText(value).replace(/[，。！？、；：""''「」『』,.!?;:()（）\-\s]/g, "");

/**
 * 确定性补齐 ID 绑定：模型不再输出 character_ids / prop_ids / scene_id，
 * 后端按名字命中白名单回填，零额外 token 且不受弱模型漏字段影响。
 */
export function enrichDecisionScenes(scenes: ChapterScenePlan[], input: Pick<LayeredInput, "characterRefs" | "propRefs" | "sceneRefs" | "environments">): ChapterScenePlan[] {
    const uniqueNames = (refs: Array<{ name: string; id: string }>) => {
        const names = new Map<string, Set<string>>();
        for (const row of refs) if (row.name && row.id) {
            const ids = names.get(row.name) || new Set<string>();
            ids.add(row.id); names.set(row.name, ids);
        }
        return new Map([...names].filter(([, ids]) => ids.size === 1).map(([name, ids]) => [name, [...ids][0]]));
    };
    const charByName = uniqueNames(input.characterRefs || []);
    const propByName = uniqueNames(input.propRefs || []);
    const sceneByName = uniqueNames(input.sceneRefs?.length ? input.sceneRefs : input.environments || []);
    return scenes.map(scene => ({
        ...scene,
        beats: scene.beats.map(beat => {
            // 台词提及、标题和画外音不等于同框。动作与画面两栏都可能单独列出旁听者。
            const text = [beat.action, beat.visual, beat.imagePrompt].map(field =>
                (field || "").replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, "")).join("\n");
            const clauses = text.split(/[，。；！？\n]/u);
            const charIds = new Set(beat.characterIds || []);
            for (const [name, id] of charByName) {
                if (beat.offscreenCharacterIds?.includes(id)) continue;
                const visible = clauses.some(part => {
                    const at = part.indexOf(name);
                    if (at < 0 || /画外音|画外声|广播声|未出镜|不在场|提到|谈起|说起|没有出场/.test(part)) return false;
                    // “远处是某人去年建的房子”仅描述物件归属，另有出镜动作时仍按动作补齐。
                    return !/^(?:去年|前年|当年|曾经|以前|过去)[^，。；！？]*的.+/u.test(part.slice(at + name.length));
                });
                if (visible || (beat.speaker === name && !/画外音|画外声|广播声|未出镜/.test(text))) charIds.add(id);
            }
            const propIds = new Set(beat.propIds || []);
            for (const [name, id] of propByName) if (text.includes(name)) propIds.add(id);
            const sceneId = beat.sceneId || (scene.sceneName ? sceneByName.get(scene.sceneName) || "" : "");
            return { ...beat, characterIds: [...charIds], propIds: [...propIds], sceneId };
        }),
    }));
}

/**
 * 台词逐字兜底：原文引号台词若被弱模型漏掉，按说话人和内容重合度确定性补挂到对应镜，
 * 保证「原文 N 句 = 分镜 N 句」不依赖模型记性。
 */
export function ensureQuotedDialogue(scenes: ChapterScenePlan[], sourceBlock: string): ChapterScenePlan[] {
    const quotes = extractQuotedDialogue(sourceBlock);
    if (!quotes.length) return scenes;
    const dialogueOf = (beat: ChapterBeat) => normSpeech(beat.dialogue || "");
    const allBeats = scenes.flatMap(scene => scene.beats);
    // Consume occurrences in order, allowing fragments only within one speaker turn.
    // Never infer ownership from similar action text or another speaker's shot.
    const turns: Array<{ speaker: string; text: string; last: number }> = [];
    for (const [index, beat] of allBeats.entries()) {
        const text = dialogueOf(beat);
        if (!text) continue;
        const speaker = normText(beat.speaker || "");
        const previous = turns.at(-1);
        if (speaker && previous?.speaker === speaker) {
            previous.text += text;
            previous.last = index;
        } else turns.push({ speaker, text, last: index });
    }
    let turn = 0;
    let previousBeat = -1;
    let rawCursor = 0;
    for (const quote of quotes) {
        const at = sourceBlock.indexOf(quote, rawCursor);
        rawCursor = Math.max(rawCursor, at + quote.length);
        const before = at > 0 ? sourceBlock.slice(Math.max(0, at - 40), at) : "";
        const speaker = /([\u4e00-\u9fa5A-Za-z0-9]{2,8})(?:说道|说|答道|答|问道|问|道)[：:，,、]?[「“『"]?\s*$/.exec(before)?.[1] || "";
        const normalized = normSpeech(quote);
        if (!normalized) continue;
        const match = turns.findIndex((candidate, index) => index >= turn
            && (!speaker || candidate.speaker === speaker) && candidate.text.includes(normalized));
        if (match >= 0) {
            const found = turns[match];
            found.text = found.text.slice(found.text.indexOf(normalized) + normalized.length);
            turn = match;
            previousBeat = found.last;
            continue;
        }
        // Only a single silent candidate after the previous occurrence is a safe
        // fallback. Do not append a full quote after a partial spoken fragment.
        const candidates = allBeats.filter((beat, index) => index > previousBeat
            && !beat.dialogue && (!speaker || beat.speaker === speaker
                || (!beat.speaker && normText(beat.action || beat.visual || "").includes(speaker))));
        // Legacy quote-only blocks with exactly one silent shot have one explicit
        // destination; keep all unattributed lines together without inventing a speaker.
        if (!speaker && allBeats.length === 1 && !allBeats[0].speaker && previousBeat === 0) {
            allBeats[0].dialogue += "\n" + quote;
            continue;
        }
        if (candidates.length === 1) {
            const target = candidates[0];
            target.dialogue = quote;
            if (speaker && !target.speaker) target.speaker = speaker;
            previousBeat = allBeats.indexOf(target);
        }
    }
    return scenes;
}

/** L0：按场次/段落把本集大纲切成小批；原文块每批原样带上，确保台词逐字提取不漏句。 */
export function buildStoryboardBatches(input: LayeredInput, options?: { maxBatchChars?: number }): StoryboardBatch[] {
    const maxChars = Math.max(20, Math.floor(options?.maxBatchChars ?? MAX_BATCH_CHARS));
    const { bodyText, sourceBlock, ruleLines } = splitChapterBody(input.chapterBody);
    if (input.originalSource?.trim() && !input.timedShotCount) {
        const spans = sourceSpans(input.originalSource, maxChars);
        return spans.map((span, index) => ({
            index, bodyText: span.text, sourceBlock: "", originalSpan: span,
            ruleLines, isFirst: index === 0, isLast: index === spans.length - 1,
            expectedShots: estimateShots(span.text),
        }));
    }
    const paragraphs = bodyText.split(/\r?\n{2,}|\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!paragraphs.length) return [];
    const chunks: string[] = [];
    let current: string[] = [];
    let chars = 0;
    for (const para of paragraphs) {
        if (current.length && chars + para.length > maxChars) {
            chunks.push(current.join("\n"));
            current = [];
            chars = 0;
        }
        current.push(para);
        chars += para.length + 1;
    }
    if (current.length) chunks.push(current.join("\n"));
    const total = chunks.length;
    return chunks.map((text, index) => ({
        index,
        bodyText: text,
        // 原文块是台词逐字真值源，按批复制而不是按字数切分，绝不因批次边界漏掉引号台词。
        sourceBlock,
        ruleLines: index === total - 1 ? ruleLines : "",
        isFirst: index === 0,
        isLast: index === total - 1,
        expectedShots: estimateShots(text),
    }));
}

function refLines(refs: ChapterDemandRef[] | undefined, empty: string): string {
    return refs?.length ? refs.map(item => `- ${item.id}｜${item.name}`).join("\n") : empty;
}

function sharedTicket(input: LayeredInput): string[] {
    const lines: string[] = [];
    const environments = input.environments.length
        ? input.environments.map(item => `- "${item.id}"（场景名：${item.name}）`).join("\n")
        : "（未登记场景环境，sceneName 写具体地名）";
    lines.push("本集角色清单（供后端自动绑定参考图，无需输出 ID）：", refLines(input.characterRefs, "（无登记角色）"));
    lines.push("本集道具清单（无需输出 ID）：", refLines(input.propRefs, "（无登记道具）"));
    lines.push("场景清单：", input.sceneRefs?.length ? refLines(input.sceneRefs, environments) : environments);
    const style = String(input.stylePrompt || "").trim();
    const visualRules = String(input.visualRules || "").trim();
    if (style || visualRules) {
        lines.push("视觉风格与画面规则（全片统一）：");
        if (style) lines.push(`- 视觉风格：${style.slice(0, 400)}`);
        if (visualRules) lines.push(`- 画面规则：${visualRules.slice(0, 400)}`);
    }
    // 技能正文截前 400 字：足够保住方法约束，又不让长文档在每批烧输入 token。
    const skill = String(input.skillContent || "").trim();
    if (skill) lines.push(`【分镜方法要点】\n${skill.slice(0, 400)}`);
    const sceneHints = String(input.sceneHints || "").trim();
    if (sceneHints) lines.push(`场次提示：${sceneHints.slice(0, 300)}`);
    return lines;
}

/**
 * L1：弱模型决策层提示词。只要求 6 个决策字段、≤4 镜/批；
 * demand 展示正文、character_ids/prop_ids/scene_id 绑定、台词逐字兜底全由后端确定性完成。
 */
export function buildDecisionPrompt(input: LayeredInput, batch: StoryboardBatch, anchor?: ShotAnchor): { system: string; user: string } {
    const pacingBand = input.pacing || "舒缓";
    const maxSec = Math.max(1, Math.floor(input.maxShotSeconds ?? 5));
    const schema = `{"scenes":[{"sceneName":"2-10字地名","beats":[{"title":"镜头小标题","action":"本镜一句话可见动作","shotSize":"特写/近景/中景/全景/远景","seconds":数字,"dialogue":"逐字台词或空","speaker":"说话人或空","offscreen_character_ids":["仅画外发声时按清单填写"]}]}]}`;
    if (batch.originalSpan) {
        const sourceSchema = schema.replace('"offscreen_character_ids"', '"sourceQuote":"逐字原文连续片段","character_ids":["实际出镜角色ID"],"prop_ids":["实际画面道具ID"],"offscreen_character_ids"');
        return {
            system: [
                "你是短剧分镜编剧。只改编本批原文，按地点切换拆场，只输出合法 JSON，不要解释或围栏。",
                `JSON 结构：${sourceSchema}`,
                "逐镜 sourceQuote 逐字摘录原文连续片段，按源顺序，不重复、不留空；拼接后必须完整覆盖本批原文（仅可省略片段边缘的标点/空白）。不要用梗概代替原文。",
                "原文每个行为、无对白角色的反应、场景与道具都须落实到对应镜的 action；显式填写 character_ids（仅实际出镜全部人物）、offscreen_character_ids（仅画外发声人物）、prop_ids（画面道具）；无则 []。不要因谈话提及某人而把他算入画。各 ID 从下方清单逐字复制，未知身份在 action 明示并留待核对，不编造 ID。",
                "原文明示的对白逐字填写 dialogue 和 speaker，无对白留空。不为叙事新增旁白、不漏掉静默动作。",
                `每镜 seconds 取 2-${maxSec} 秒，过长原话按自然停顿分镜；景别按叙事变化，节奏「${pacingBand}」。`,
                ...sharedTicket(input).map(line => line.replace("供后端自动绑定参考图，无需输出 ID", "逐字复制所需 ID").replace("无需输出 ID", "逐字复制所需 ID")),
            ].filter(Boolean).join("\n"),
            user: [
                `章节标题：${input.chapterTitle}`,
                `【本批原文·位置 ${batch.originalSpan.start}–${batch.originalSpan.end}（仅拆此范围）】`,
                batch.originalSpan.text,
                batch.ruleLines.slice(0, 500),
                batch.isFirst && input.hook ? `开场钩子（首镜要建立）：${input.hook}` : "",
                batch.isLast && input.cliffhanger ? `结尾悬念（末镜停在此处）：${input.cliffhanger}` : "",
                anchor ? `【上一批末镜锚点·不要重复其剧情】\n场次：${anchor.sceneName}｜镜题：${anchor.title}｜动作：${anchor.action}` : "",
                "按原文完整覆盖拆镜，不为凑镜数省略任何动作。",
            ].filter(Boolean).join("\n"),
        };
    }
    const system = [
        "你是短剧分镜编剧。只拆本批正文，按地点切换拆场，只输出一个合法 JSON 对象，不要解释或围栏。",
        `JSON 结构（严禁输出 demand、imagePrompt、videoPrompt、character_ids、prop_ids、scene_id、sourceQuote 等其它字段）：${schema}`,
        "硬要求：",
        "1. 只写本批正文对应镜头，不补造后文；同地点连续镜头放同一 scenes 条目，地点切换才另起一条。",
        `2. 每镜 seconds 取 2-${maxSec} 秒且不要全给同一个数，节奏「${pacingBand}」；长句沿句号拆连续 beat。`,
        "3. 下方原文台词清单必须逐字填进对应镜的 dialogue；说话人填真实姓名，无对白留空字符串。",
        "4. action 只写人物可见动作因果链，不写环境、光线、心理判断；shotSize 按叙事需要变化。发声但不出镜的角色填 offscreen_character_ids；没有画外角色给空数组。",
        ...sharedTicket(input),
    ].filter(Boolean).join("\n");
    const user = [
        `章节标题：${input.chapterTitle}`,
        "【本批正文（只拆这部分）】",
        batch.bodyText,
        compactSourceBlock(batch.sourceBlock),
        batch.ruleLines.slice(0, 500),
        batch.isFirst && input.hook ? `开场钩子（首镜要建立）：${input.hook}` : "",
        batch.isLast && input.cliffhanger ? `结尾悬念（末镜停在此处）：${input.cliffhanger}` : "",
        anchor ? `【上一批末镜锚点·保持连贯，不要重复其动作】\n场次：${anchor.sceneName}｜镜题：${anchor.title}｜动作：${anchor.action}${anchor.dialogue ? `｜台词：${anchor.dialogue}` : ""}` : "",
        `本批约 ${Math.min(batch.expectedShots, MAX_BATCH_SHOTS)} 镜；按剧情自然拆场，不要为凑镜数拆分或补造。`,
    ].filter(Boolean).join("\n");
    return { system, user };
}

/** 从模型回包里取首个可解析的完整 JSON 对象（围栏 / 裸对象 / 平衡括号）。 */
function extractJsonObject(text: string): string | null {
    const raw = String(text || "");
    const fenced = /```(?:json)?\s*([\s\S]*?)```/gi.exec(raw);
    const candidates: string[] = [];
    if (fenced) candidates.push(fenced[1].trim());
    const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== "{") continue;
        let depth = 0, inStr = false, esc = false, closed = -1;
        for (let j = i; j < raw.length; j++) {
            const ch = raw[j];
            if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') { inStr = true; continue; }
            if (ch === "{") depth++;
            else if (ch === "}") { depth--; if (depth === 0) { closed = j; break; } }
        }
        if (closed > i) candidates.push(raw.slice(i, closed + 1));
    }
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
        } catch { /* 继续试下一个候选 */ }
    }
    return null;
}

function parseDecisionRaw(raw: string, input: LayeredInput, batch?: StoryboardBatch): ChapterScenePlan[] {
    const options = {
        environments: input.environments,
        allowedCharacterIds: new Set((input.characterRefs || []).map(item => item.id)),
        allowedPropIds: new Set((input.propRefs || []).map(item => item.id)),
        allowedSceneIds: new Set((input.sceneRefs || input.environments).map(item => item.id)),
        characterRefs: input.characterRefs,
        propRefs: input.propRefs,
        sceneRefs: input.sceneRefs || input.environments.map(item => ({ id: item.id, name: item.name })),
    };
    const object = extractJsonObject(raw);
    const text = object || raw;
    if (batch?.originalSpan) {
        const normalized = normalizeChapterDemandTrailingCommas(text);
        const record = restoreMissingChapterDemandText(normalized) || normalized;
        const scenes = parseChapterDemand(record, options).scenes;
        assertSourceScopedReply(JSON.parse(extractJsonObject(record) || record), scenes, input);
        const sourceDigest = createHash("sha256").update(input.originalSource!).digest("hex");
        for (const evidence of validateSourceCoverage(batch.originalSpan, scenes)) {
            evidence.beat.sourceAnchor = { unit: "utf16", sourceDigest, start: evidence.offset, end: evidence.offset + evidence.quote.length };
        }
        const sceneByName = new Map((input.sceneRefs || input.environments).filter(row => (input.sceneRefs || input.environments).filter(other => other.name === row.name).length === 1).map(row => [row.name, row.id]));
        return scenes.map(scene => {
            const environmentId = scene.sceneName && sceneByName.get(scene.sceneName) || scene.environmentId;
            return { ...scene, environmentId, beats: scene.beats.map(beat => ({ ...beat, sceneId: beat.sceneId || environmentId })) };
        });
    }
    try {
        return enrichDecisionScenes(parseChapterDemand(text, options).scenes, input);
    } catch (error) {
        const normalized = normalizeChapterDemandTrailingCommas(text);
        const withDemand = restoreMissingChapterDemandText(normalized);
        const candidate = withDemand || normalized;
        if (candidate === text) throw error;
        return enrichDecisionScenes(parseChapterDemand(candidate, options).scenes, input);
    }
}

function beatKey(beat: ChapterBeat): string {
    return [beat.speaker, beat.sourceQuote, beat.dialogue, beat.title, beat.action || beat.visual]
        .map(item => String(item || "").trim().replace(/\s+/g, "")).filter(Boolean).join("|");
}

/** 按 demand 标记生成给人看的需求正文，不再让模型重复输出一份。 */
export function renderDemand(scenes: ChapterScenePlan[]): string {
    const lines: string[] = [];
    let ordinal = 0;
    for (const scene of scenes) {
        lines.push(`【场景：${scene.sceneName || scene.environmentId}】`, "【时间：未指定】");
        for (const beat of scene.beats) {
            lines.push(`【镜头 ${++ordinal}】`, String(beat.action || beat.visual || "").trim());
            if (beat.dialogue) lines.push(`${beat.speaker ? `${beat.speaker}：` : ""}${beat.dialogue}`);
        }
    }
    return lines.join("\n");
}

/**
 * L3 合并：按批合并 scenes，去重整集回包/批间重复，确定性生成 demand。
 * 兼容旧模型或测试替身一次返回整集：若首批回包已覆盖全部预期镜数，直接收敛，不再请求余下批次。
 */
export function mergeDecisionReplies(
    replies: DecisionReply[],
    batches: StoryboardBatch[],
    input: LayeredInput,
): { demand: string; scenes: ChapterScenePlan[]; fullEpisodeReply: boolean } {
    const scenes: ChapterScenePlan[] = [];
    if (batches.some(batch => batch.originalSpan)) {
        for (const reply of replies) {
            const batch = batches.find(item => item.index === reply.batchIndex);
            if (!batch?.originalSpan) throw new Error("STORYBOARD_SOURCE_COVERAGE: 找不到该批次的原文范围");
            for (const scene of parseDecisionRaw(reply.raw, input, batch)) {
                // An identical action at the next original offset is another
                // occurrence, not duplicated output.
                const previous = scenes.at(-1);
                if (previous?.environmentId === scene.environmentId && previous.sceneName === scene.sceneName) previous.beats.push(...scene.beats);
                else scenes.push({ ...scene, beats: [...scene.beats] });
            }
        }
        if (!scenes.length) throw new Error("CHAPTER_DEMAND_SCENES: 分层决策回包没有产出可解析的 scenes");
        return { demand: renderDemand(scenes), scenes, fullEpisodeReply: false };
    }
    const expectedTotal = batches.reduce((sum, b) => sum + b.expectedShots, 0);
    let fullEpisodeReply = false;
    for (const reply of replies) {
        const parsedScenes = parseDecisionRaw(reply.raw, input);
        const parsedBeats = parsedScenes.reduce((sum, s) => sum + s.beats.length, 0);
        if (replies.length === 1 && batches.length > 1 && parsedBeats >= expectedTotal) fullEpisodeReply = true;
        // Batch overlap is a suffix/prefix, not global uniqueness. A scene may
        // legitimately recur later, and a spoken line may occur repeatedly.
        const identity = (scene: ChapterScenePlan, beat: ChapterBeat) => JSON.stringify([
            scene.environmentId, scene.sceneName, beatKey(beat),
        ]);
        const existingKeys = scenes.flatMap(scene => scene.beats.map(beat => identity(scene, beat)));
        const nextKeys = parsedScenes.flatMap(scene => scene.beats.map(beat => identity(scene, beat)));
        let overlap = Math.min(existingKeys.length, nextKeys.length);
        while (overlap && !existingKeys.slice(-overlap).every((key, i) => key === nextKeys[i])) overlap--;
        const quoted = extractQuotedDialogue(splitChapterBody(input.chapterBody).sourceBlock).map(normSpeech);
        const retained = scenes.flatMap(scene => scene.beats).map(beat => normSpeech(beat.dialogue || ""));
        const wouldLoseOccurrence = parsedScenes.flatMap(scene => scene.beats).slice(0, overlap).some(beat => {
            const line = normSpeech(beat.dialogue || "");
            return line && quoted.filter(q => q === line).length > retained.filter(q => q === line).length;
        });
        if (wouldLoseOccurrence) overlap = 0;
        for (const scene of parsedScenes) {
            const skip = Math.min(overlap, scene.beats.length);
            overlap -= skip;
            const beats = scene.beats.slice(skip).filter(beat => beatKey(beat));
            if (!beats.length) continue;
            const existing = scenes.at(-1);
            if (existing?.environmentId === scene.environmentId && existing.sceneName === scene.sceneName) existing.beats.push(...beats);
            else scenes.push({ ...scene, beats });
        }
    }
    if (!scenes.length) throw new Error("CHAPTER_DEMAND_SCENES: 分层决策回包没有产出可解析的 scenes");
    // 弱模型可能漏掉原文引号台词：程序按逐字真值补齐，再生成展示正文，保证台词零遗漏。
    const completed = ensureQuotedDialogue(scenes, splitChapterBody(input.chapterBody).sourceBlock);
    return { demand: renderDemand(completed), scenes: completed, fullEpisodeReply };
}

export function lastAnchorOf(scenes: ChapterScenePlan[]): ShotAnchor | undefined {
    const lastScene = scenes[scenes.length - 1];
    const lastBeat = lastScene?.beats[lastScene.beats.length - 1];
    if (!lastScene || !lastBeat) return undefined;
    return {
        sceneName: lastScene.sceneName || lastScene.environmentId,
        environmentId: lastScene.environmentId,
        title: lastBeat.title,
        action: String(lastBeat.action || lastBeat.visual || ""),
        dialogue: lastBeat.dialogue || "",
        imagePrompt: lastBeat.imagePrompt || "",
    };
}

export function flattenShots(scenes: ChapterScenePlan[]): ExpansionTarget[] {
    const out: ExpansionTarget[] = [];
    scenes.forEach((scene, sceneIndex) => scene.beats.forEach((beat, beatIndex) => {
        out.push({
            globalIndex: out.length,
            sceneIndex,
            sceneName: scene.sceneName || scene.environmentId,
            environmentId: scene.environmentId,
            title: beat.title || `镜头 ${beatIndex + 1}`,
            action: String(beat.action || beat.visual || ""),
            shotSize: beat.shotSize || "中景",
            seconds: beat.seconds || 3,
            dialogue: beat.dialogue || "",
        });
    }));
    return out;
}

/** L2：画面扩写提示词。每场景首镜完整写起幅，后续只写增量，避免复述环境烧 token。 */
export function buildExpansionPrompt(input: LayeredInput, targets: ExpansionTarget[], sceneAnchor?: ShotAnchor): { system: string; user: string } {
    const style = String(input.stylePrompt || "").trim();
    const visualRules = String(input.visualRules || "").trim();
    const system = [
        "你是分镜画面执行师。只为给定镜头写起幅构图与镜内时序，不改编剧情、不新增镜头、不写场次与对白。",
        `只输出唯一合法 JSON：{"beats":[{"index":整数,"imagePrompt":"起幅静止构图","videoPrompt":"按时间顺序的动作与运镜"}]}，不要围栏或解释。index 必须逐个对应输入镜头序号。`,
        "硬要求：",
        "1. 每镜 imagePrompt 写第一帧的站位与朝向、动作起始姿态、表情、构图、光线方向；videoPrompt 写本镜秒数内按时间顺序发生的动作与运镜（如「0-2 秒……，2-5 秒……」）。两者都不复制 action。",
        "2. 场景首镜完整写环境陈设与光线（40 字以上）；同一场景后续镜头只写相对首镜新增或变化的部分，不限字数，禁止整段复述环境凑字数。",
        "3. 只写可见表现（手指收紧、视线避开、肩颈前倾），禁止「神情坚定」「气氛紧张」这类不可拍的心理判断，禁止音乐、字幕、转场特效。",
        ...(style || visualRules ? [`视觉风格与画面规则（每镜构图、光线、色彩照此执行）：${[style, visualRules].filter(Boolean).join("；")}`] : []),
    ].join("\n");
    const user = [
        sceneAnchor ? `【本场景首镜锚点·后续镜头只写相对它的变化】\n${sceneAnchor.action}${sceneAnchor.imagePrompt ? `\n首镜构图：${sceneAnchor.imagePrompt}` : ""}` : "【本场景首镜：请完整建立环境与光线】",
        "【待扩写镜头】",
        ...targets.map(t => `index=${t.globalIndex}｜场次=${t.sceneName}｜镜题=${t.title}｜景别=${t.shotSize}｜时长=${t.seconds}秒｜动作=${t.action}${t.dialogue ? `｜台词=${t.dialogue}` : ""}`),
    ].join("\n");
    return { system, user };
}

export function parseExpansionReply(raw: string, allowedIndices: Set<number>): ExpansionItem[] {
    const object = extractJsonObject(raw);
    if (!object) throw new Error("CHAPTER_EXPANSION_JSON: 画面扩写回包没有可解析的 JSON 对象");
    let parsed: any;
    try { parsed = JSON.parse(object); } catch { throw new Error("CHAPTER_EXPANSION_JSON: 画面扩写回包 JSON 非法"); }
    const items = Array.isArray(parsed?.beats) ? parsed.beats : [];
    if (!items.length) throw new Error("CHAPTER_EXPANSION_EMPTY: 画面扩写回包没有 beats");
    const out: ExpansionItem[] = [];
    for (const item of items) {
        const index = Number(item?.index);
        const imagePrompt = String(item?.imagePrompt || "").trim();
        const videoPrompt = String(item?.videoPrompt || "").trim();
        if (!allowedIndices.has(index) || (!imagePrompt && !videoPrompt)) continue;
        if (out.some(existing => existing.index === index)) continue;
        out.push({ index, imagePrompt, videoPrompt });
    }
    if (!out.length) throw new Error("CHAPTER_EXPANSION_EMPTY: 画面扩写回包没有匹配到有效镜头");
    return out;
}

export function applyExpansion(scenes: ChapterScenePlan[], items: ExpansionItem[]): ChapterScenePlan[] {
    const byIndex = new Map(items.map(item => [item.index, item]));
    let cursor = 0;
    return scenes.map(scene => ({
        ...scene,
        beats: scene.beats.map(beat => {
            const expansion = byIndex.get(cursor++);
            if (!expansion) return beat;
            return {
                ...beat,
                ...(expansion.imagePrompt ? { imagePrompt: expansion.imagePrompt } : {}),
                ...(expansion.videoPrompt ? { videoPrompt: expansion.videoPrompt } : {}),
            };
        }),
    }));
}

export type ExpansionBatch = { targets: ExpansionTarget[]; sceneIndex: number; anchorFromGlobalIndex?: number };

/** 按场景分组、每批 ≤8 镜切扩写任务；同场景跨批时由调度层用已生成首镜的真实构图做锚点。 */
export function buildExpansionBatches(targets: ExpansionTarget[]): ExpansionBatch[] {
    const out: ExpansionBatch[] = [];
    const firstIndexOfScene = new Map<number, number>();
    for (const target of targets) if (!firstIndexOfScene.has(target.sceneIndex)) firstIndexOfScene.set(target.sceneIndex, target.globalIndex);
    let bucket: ExpansionTarget[] = [];
    let currentScene = -1;
    const flush = () => {
        if (bucket.length) {
            const first = firstIndexOfScene.get(currentScene);
            out.push({
                targets: bucket,
                sceneIndex: currentScene,
                ...(first !== undefined && first < bucket[0].globalIndex ? { anchorFromGlobalIndex: first } : {}),
            });
        }
        bucket = [];
    };
    for (const target of targets) {
        if (currentScene !== -1 && target.sceneIndex !== currentScene) flush();
        currentScene = target.sceneIndex;
        bucket.push(target);
        if (bucket.length >= MAX_EXPANSION_SHOTS) flush();
    }
    flush();
    return out;
}

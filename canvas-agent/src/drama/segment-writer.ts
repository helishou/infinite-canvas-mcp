/**
 * 段视频提示词撰写（纯函数，移植影策 production/segment_writer.go）。
 *
 * 影策 prompts 阶段：每段一次文本 LLM 写完整视频提示词，发给多镜头视频模型；
 * 本地此前只有 composeSegmentPrompt 的机械拼稿，没有「让模型撰写」能力。
 * 本模块提供：写作 system/user 模板（含参考图 header 预算）、清洗与参考图编号归一。
 * 模型回包由调用方写回画布 H3 clip.prompt（视频生成真正读取的字段）。
 */

import { mapH3PromptOutsideDialogue, noDialogue } from "../canvas/h3-subject-map.js";
import { readH3PromptSection } from "../plugins/minimax-h3/prompt-sections.js";
import { writerDialogueCues, projectWriterDialogue, type WriterDialogue } from "./writer-dialogue.js";
export { projectWriterDialogue, writerDialogueWarnings } from "./writer-dialogue.js";
export { formalClipScheduleIssue, renderWriterClipSchedule, resyncClipPromptSchedule } from "./formal-clip-schedule.js";

export type SegmentWriterShot = {
    /** 镜头内序号对应的起止秒（素材稿时间码以此为准）。 */
    startSec: number;
    endSec: number;
    /** 画面内容。 */
    visual: string;
    /** 运镜/摄影。 */
    camera?: string;
    /** 本镜动作（影策 action）：画面里发生的具体动作，与静态构图分开。 */
    action?: string;
    /** 本镜起幅画面（影策 imagePrompt）：站位、朝向、表情、构图、光线、环境。 */
    imagePrompt?: string;
    /** 本镜镜内动作与运镜的时序（影策 videoPrompt），写清起止。 */
    videoPrompt?: string;
    /** 本镜对应原文小句（影策 sourceQuote），作为剧情依据交给写作模型。 */
    sourceQuote?: string;
    /** 台词（逐字保留）。单条兼容字段；多句优先读 dialogues。 */
    dialogue?: string;
    /** 说话人。单条兼容字段。 */
    speaker?: string;
    /** 本镜全部台词（逐字保留，按镜内先后顺序）。一个镜头 2–3 句时全部写入，优先于 dialogue/speaker。 */
    dialogues?: WriterDialogue[];
    /** A line from an earlier shot is still audible here; do not repeat the words. */
    continuesDialogue?: boolean;
    /** Formal shot features, used only to select relevant director methods. */
    features?: Record<string, unknown>;
    /** 本镜头参考图编号（1 起），用于「参考图N」。 */
    references?: number[];
};

export type SegmentWriterInput = {
    index: number;          // 0 起
    count: number;
    title: string;
    totalSec: number;
    shots: SegmentWriterShot[];
    style?: string;         // 表演风格
    cameraMotion?: string;  // 运镜风格
    aspectRatio?: string;
    artStyle?: string;      // 画风
    language?: string;
    maxChars?: number;      // 视频模型提示词硬上限，0/缺省=不设
    previousEnding?: string;
    /** 首帧来自上一段尾帧（尾帧接续能力本地已有）。 */
    firstFrame?: boolean;
    /** Previous take is a soft motion reference, never a forced pixel-identical first frame. */
    tailFrameReference?: boolean;
    /**
     * 显式选择的视觉风格模板英文正文。撰写期写进可见正文，运行时不再注入。
     * undefined=源稿未声明；空串=显式无风格模板。
     */
    styleText?: string;
    /** 画布场景色卡说明（场景名、色卡提示词与 HEX 色号）。撰写期写进可见正文，运行时不再追加。 */
    sceneColorNotes?: string[];
    /** 并行独立出片（不依赖上一段画面）。 */
    independent?: boolean;
    skillName?: string;
    skillPath?: string;
    skillContent?: string;
    directorMethods?: Partial<Record<"shots" | "performance" | "continuity" | "assets" | "model" | "effects", string>>;
    /** 本段参考图数量，用于勾选/校验引用编号。 */
    referenceCount?: number;
    /** 本段参考图清单（「参考图N：名称（类型）」），由后端从 asset_plan 派生。 */
    referenceLegend?: string[];
    /** 本段没有任何真参考图绑定：模板必须禁用“参考图N”编号写法。 */
    noReferenceBindings?: boolean;
    /**
     * 输出格式：缺省/显式 h3-six-section=MiniMax H3 原生六段式英文（唯一默认交付格式）；
     * 只有调用方明确传入 "material" 才走旧中文素材稿模板（保留旧链路/测试兼容，不再是默认）。
     */
    outputFormat?: "material" | "h3-six-section";
};

/** Pure writer legend from the current, already-numbered Picture slots. No
 * vision inference: use formal identity/role names and declare each image's job. */
export function writerPictureLegend(
    bindings: ReadonlyArray<Record<string, unknown>>,
    names: Readonly<Record<string, string>> = {},
    subjects: ReadonlyArray<Record<string, unknown>> = [],
): string[] {
    const subjectRows = new Map(subjects.map(row => [String(row.id || ""), row]));
    return bindings.flatMap(binding => {
        const ordinal = Number(binding.ordinal);
        if (binding.enabled === false || !Number.isInteger(ordinal) || ordinal < 1) return [];
        const role = String(binding.role || "other");
        const label = String(binding.label || "").replace(/<Picture\s+\d+>/giu, "").trim();
        const subject = subjectRows.get(String(binding.subjectId || ""));
        const name = String(subject?.name || subject?.display_name || "") || names[String(binding.id || "")] || String(binding.name || label || binding.assetId || binding.id || "");
        const supplied = Array.isArray(binding.picturePurpose) ? binding.picturePurpose.map(String) : [];
        const purposes = [...new Set(supplied.map(item => item === "wardrobe" ? "clothing" : item))];
        const fallback = binding.usage === "continuity_reference" ? "motion" : role === "character_identity" ? "identity" : role === "character_turnaround" ? "body"
            : role === "scene" ? "environment" : role === "prop" ? "prop" : role === "storyboard" || role === "keyframe" ? "composition"
            : "reference";
        const use = purposes.length ? purposes : [fallback];
        const isCharacter = role.startsWith("character_") || use.includes("identity") || subject?.kind === "character";
        const meaning = isCharacter && !use.includes("identity")
            ? "; only the listed purpose; never copy the pictured person's facial identity or cast an extra subject"
            : use.includes("identity") ? "; preserve this person's identity without inventing physical traits" : "";
        return [`<Picture ${ordinal}>：${name} (${role}; purpose=${use.join(", ")}${subject ? "; formal owner=" + String(subject.id) : ""}${meaning})`];
    });
}

/** Explicit v2 source dialogue is authoritative even for a silent Clip.
 * Older source drafts can lack speech structure, so don't invent certainty. */
export function writerSpeechIssue(prompt: string, shots: ReadonlyArray<Pick<SegmentWriterShot, "dialogues" | "dialogue">>): string | undefined {
    const spoken = (value: string) => [...value.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m => m[0]);
    const all = spoken(prompt);
    const detailed = readH3PromptSection(prompt, "detailed_description") || readH3PromptSection(prompt, "integrated_multimodal_description");
    const inside = spoken(detailed);
    const message = "CLIP_DIALOGUE_MISMATCH: 正文仅允许镜内 <d> 原文对白，禁止附加人声、旁白或朗读动作说明";
    if (all.length !== inside.length) return message;
    const opened = prompt.match(/<d(?:\s[^>]*)?>/giu) || [];
    const closed = prompt.match(/<\/d>/giu) || [];
    if (opened.length !== all.length || closed.length !== all.length || all.some(tag => /<d(?:\s[^>]*)?>/iu.test(tag.slice(tag.indexOf(">") + 1)))) return message;
    const expected = shots.flatMap(shot => (shot.dialogues?.length ? shot.dialogues.map(line => line.text) : shot.dialogue ? [shot.dialogue] : []).filter(line => line.trim()));
    const actual = inside.map(tag => tag.replace(/^<d(?:\s[^>]*)?>\s*(?:\[[^\]\r\n]+\]\s*)?/iu, "").replace(/<\/d>$/iu, "").trim());
    // Keep deliberate sentence segmentation, but never add or replace spoken words.
    if (actual.some(line => !line || /<[^>]*>/u.test(line)) || actual.join("") !== expected.map(line => line.trim()).join("")) return message;
    return undefined;
}

/**
 * 写作模型常把台词自带的成对弯引号当包装剥掉（词面逐字一致、只差引号），
 * 整段被 CLIP_DIALOGUE_MISMATCH 拒收。只在条数一致、且每行词面与源稿相同
 * （差一层成对 “ ”）时按源稿逐字恢复引号包装；不改任何 spoken words，
 * 任一行词面不同就整段原样交回校验拒收。
 */
export function restoreQuotedDialogueLines(prompt: string, shots: ReadonlyArray<Pick<SegmentWriterShot, "dialogues" | "dialogue">>): string {
    const expected = shots.flatMap(shot => (shot.dialogues?.length ? shot.dialogues.map(line => line.text) : shot.dialogue ? [shot.dialogue] : []))
        .filter(line => line.trim()).map(line => line.trim());
    const tagRe = /<d(\s[^>]*)?>([\s\S]*?)<\/d>/giu;
    const all = [...prompt.matchAll(tagRe)];
    if (!expected.length || all.length !== expected.length) return prompt;
    const detailed = readH3PromptSection(prompt, "detailed_description") || readH3PromptSection(prompt, "integrated_multimodal_description");
    if (!detailed || [...detailed.matchAll(tagRe)].length !== all.length) return prompt;
    if (all.some(tag => /<[^>]*>/u.test(tag[2]))) return prompt;
    const stripLang = (content: string) => content.replace(/^\s*\[[^\]\r\n]+\]\s*/u, "");
    const peel = (line: string) => (/^“[\s\S]*”$/.test(line) ? line.slice(1, -1).trim() : line);
    const edits: Array<{ start: number; end: number; text: string }> = [];
    for (const [index, tag] of all.entries()) {
        const bare = stripLang(tag[2]).trim();
        const want = expected[index];
        if (bare === want) continue;
        const wrapped = peel(want) === want ? `“${want}”` : want;
        if (bare !== peel(want) && bare !== wrapped) return prompt;
        const langMatch = tag[2].match(/^\s*(\[[^\]\r\n]+\]\s*)/u);
        const prefix = langMatch ? langMatch[1] : "[Chinese] ";
        edits.push({ start: tag.index!, end: tag.index! + tag[0].length, text: `<d${tag[1] || ""}>${prefix}${want}</d>` });
    }
    if (!edits.length) return prompt;
    let out = prompt;
    for (const edit of edits.reverse()) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    return out;
}

/** Read-only pre-submit check. Old or manually supplied drafts with no explicit
 * dialogue inventory cannot prove silence. Historical media is never changed. */
export function formalClipSpeechIssue(source: Record<string, unknown> | undefined, segmentId: string, prompt: string) {
    if (!source || source.version !== 2 || (source.prompt_assembly as Record<string,unknown> | undefined)?.version !== 2
        || (source.ledger as Record<string,unknown> | undefined)?.contract_version !== 2
        || !validateH3SixSectionPrompt(prompt).ok) return;
    const rows = (value: unknown) => Array.isArray(value) ? value.filter(item => item && typeof item === "object") as Record<string,unknown>[] : [];
    const clip = rows(source.segments).find(item => item.id === segmentId);
    const ids = Array.isArray(clip?.shot_ids) ? clip.shot_ids : [];
    const byId = new Map(rows(source.shots).map(shot => [shot.id, shot]));
    const ordered = ids.map(id => byId.get(id));
    if (!ids.length || ordered.some(shot => !shot)) return;
    const shots = ordered as Record<string,unknown>[];
    if (!shots.every(shot => Array.isArray(shot.dialogues)) && !rows(source.utterances).length) return;
    const issue = writerSpeechIssue(prompt, projectWriterDialogue(source, shots, Number(source.fps_num || 24) / Number(source.fps_den || 1)));
    if (issue) return {code:"CLIP_DIALOGUE_MISMATCH" as const,message:issue};
}

export const SEGMENT_WRITER_SYSTEM =
    "你是 AI 短剧的分镜导演兼表演指导，专门为多镜头视频生成模型撰写整段视频提示词。" +
    "你写的提示词会被原样发送给视频模型，所以必须具体到站位、朝向、表情与表演、台词的语气、手部与道具归属、运镜和每个时间片的动作，" +
    "禁止空泛形容。人物要像在演戏而不是摆拍，台词要像在说话而不是朗读。只输出提示词正文，不要任何解释、标题前缀或代码块。";

/** H3 六段式英文提示词的 system：对齐 MiniMax H3 原生 r2v 协议与 ep2 已验证格式。 */
export const H3_SIX_SECTION_SYSTEM =
    "You are a cinematographer writing a MiniMax H3 reference-to-video (r2v) prompt for one multi-shot segment. " +
    "Output ONLY the six-section plain-text prompt, English body, with the exact English section names and no explanation, code block or markdown. " +
    "Write shootable, concrete description: framing, subject placement, micro-actions, lighting, props, camera motion and per-beat timing. " +
    "The supplied character identity/selected look pictures govern visual appearance; source prose or prior takes cannot redesign them. Never invent hair color, facial features, age, body proportions, clothing colors or accessories. Only authorized look changes may alter a locked appearance. A motion, pose, clothing-only or environment reference cannot replace a facial identity. " +
    "Write every spoken line with the official H3 dialogue protocol: `<Subject N> (S1) says with <voice>: <d>[Chinese] exact line</d>`. Keep the Chinese line verbatim inside <d>; never paraphrase, drop or translate it.";

export const SEGMENT_CONDENSE_SYSTEM =
    "你是 AI 短剧的视频提示词编辑。你只做精简：在不改变镜头结构、台词与表演的前提下删去重复和冗余描述，" +
    "让提示词符合视频模型的字数上限。只输出精简后的提示词正文，不要任何解释、标题前缀或代码块。";

// Keep frame-derived boundaries to milliseconds without changing whole-second legacy labels.
const secText = (sec: number) => Number(sec || 0).toFixed(3).replace(/(\.\d)0{2}$|([0-9])0$/, "$1$2");
const nonEmpty = (v: string | undefined, fallback: string) => (v && v.trim() ? v.trim() : fallback);
const MAX_SKILL_RUNES = 16000;
const truncate = (s: string, n: number) => Array.from(s).length <= n ? s : Array.from(s).slice(0, n).join("");

/** 参考图编号归一：@参考图1 / 参考图 1 → 参考图1。 */
export function normalizeReferenceTokens(text: string): string {
    return mapH3PromptOutsideDialogue(text, part => part.replace(/@?参考图\s*([0-9]+)/g, "参考图$1"));
}

/** 返回超出 1..count 的非法参考图引用（去重，按出现顺序）。 */
export function unknownReferenceTokens(text: string, count: number): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const re = /(?:@?参考图\s*([0-9]+)|<Picture\s+(\d+)>)/giu;
    let m: RegExpExecArray | null;
    const directions = noDialogue(text);
    while ((m = re.exec(directions))) {
        const n = Number(m[1] || m[2]);
        const label = `参考图${m[1] || m[2]}`;
        if ((Number.isFinite(n) && n >= 1 && n <= count) || seen.has(label)) continue;
        seen.add(label);
        out.push(label);
    }
    return out;
}

export const H3_SIX_SECTION_NAMES = [
    "subject_definitions",
    "summary",
    "retention_analysis",
    "detailed_description",
    "overall_soundscape",
    "non_diegetic_music",
] as const;

export type H3SixSectionValidation = { ok: true } | { ok: false; error: string; missing: string[]; placeholders: string[] };

/**
 * 六段完整性权威校验（segment-writer 单点，制作台前端与后端流水线共用同一判据）。
 * 模型可能提前收尾并吐出字面占位符（如 [detailed_description_placeholder]）后缺失后三段——
 * 残稿不得被当成功写回。本校验只管六段名齐全/非空/无 *_placeholder /无 [xxx_placeholder] 字面，
 * 不查台词/镜头细节（那是写作模板与下游编译各自的职责，避免在此复制第二套真值）。
 * non_diegetic_music 合法正文可为 "N/A"（模板明确允许），故按「段名出现且后文非空到下一段名」判，不要求长文本。
 */
export function validateH3SixSectionPrompt(text: string): H3SixSectionValidation {
    const t = String(text || "");
    // 占位符扫描：方括号形与裸形会重叠命中（如 [detailed_description_placeholder] 内含裸字面），
    // 按出现位置去重避免同一字面计两次；以最长匹配（方括号形优先）为准点名。
    const hits: Array<{ start: number; end: number; text: string }> = [];
    for (const m of t.matchAll(/\[[A-Za-z0-9_]*_placeholder\]/gi)) hits.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    for (const m of t.matchAll(/\b[A-Za-z]+_[A-Za-z0-9_]*_placeholder\b/gi)) hits.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const placeholders: string[] = [];
    let coveredEnd = -1;
    for (const hit of hits) {
        if (hit.start < coveredEnd) continue;
        placeholders.push(hit.text);
        coveredEnd = hit.end;
    }
    const sections = H3_SIX_SECTION_NAMES.map((name) => {
        const m = new RegExp(`^${name}:[ \t]*`, "m").exec(t);
        return { name, start: m ? m.index : -1, bodyStart: m ? m.index + m[0].length : -1 };
    });
    const missing = sections
        .filter((s, i) => {
            if (s.start < 0) return true;
            const next = sections[i + 1];
            const end = next && next.start >= 0 ? next.start : t.length;
            return !t.slice(s.bodyStart, end).trim();
        })
        .map((s) => s.name);
    if (placeholders.length || missing.length) {
        return {
            ok: false,
            error: `PROMPT_INCOMPLETE_H3_SIX_SECTION: 缺段[${missing.join(",") || "无"}] 占位符[${placeholders.join(",") || "无"}]，拒绝把残稿当成功写回`,
            missing,
            placeholders,
        };
    }
    return { ok: true };
}

/** The optional H3 shortening pass promises to keep each authored Picture occurrence.
 * Compare actual direction in each section, never the number of attached images.
 * Dialogue is literal text; a number spoken by a character cannot replace a visual citation. */
export function validH3Condensation(original: string, candidate: string): boolean {
    if (!validateH3SixSectionPrompt(candidate).ok) return false;
    const spoken = (value: string) => [...value.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m => m[0]);
    if (JSON.stringify(spoken(original)) !== JSON.stringify(spoken(candidate))) return false;
    const before = noDialogue(original), after = noDialogue(candidate);
    const citations = (body: string) => [...body.matchAll(/<Picture\s+(\d+)>/giu)].map(m => m[1]).sort().join(",");
    return H3_SIX_SECTION_NAMES.every(section =>
        citations(readH3PromptSection(before, section)) === citations(readH3PromptSection(after, section)));
}

/** 去掉模型偶尔包裹的代码块、前后空白与「第一行：」前缀，并归一参考图引用。 */
export function cleanWrittenPrompt(text: string): string {
    let t = String(text || "").trim();
    if (t.startsWith("```")) {
        const nl = t.indexOf("\n");
        if (nl >= 0) t = t.slice(nl + 1);
        t = t.replace(/```\s*$/, "").trim();
    }
    t = t.replace(/^第一行：/, "").trim();
    return normalizeReferenceTokens(t);
}

/**
 * 素材稿：时间码 + 台词 + 参考图编号，是写作与时间码校验的唯一依据。
 * 台词逐字来自 shots，模型不得改写。
 */
/**
 * 影策 segment_prompt.go:203-225 的「空间锁定」：场景环境只在段头写一次，后续镜头只写变化。
 * 这里对连续镜头里被整段复述的环境前缀去重——否则写作模型拿到 N 份同样的
 * 「夜色笼罩…两侧黑林…」，会把环境重复 N 遍进最终提示词。
 */
function dropRepeatedEnvPrefix(text: string, seenPrefixes: string[]): string {
    const value = text.trim();
    if (!value) return "";
    for (const prefix of seenPrefixes) {
        if (prefix && value.startsWith(prefix)) {
            const rest = value.slice(prefix.length).replace(/^[，,；;。\s]+/, "").trim();
            // 去掉前缀后仍有实质内容才用差异，否则保留原文（避免只剩标点/空串）。
            if (rest.length >= 8) return `（同上场景）${rest}`;
        }
    }
    return value;
}

export function buildSegmentDraft(shots: SegmentWriterShot[], noReferenceBindings = false): string {
    // 一句台词一行：台词：speaker：“text”。多句来自 dialogues；单条 dialogue/speaker 路径保留兼容。
    // 台词自带首尾弯引号时不再包第二层：双重引号会让写作模型把引号当包装剥掉，
    // <d> 内容与逐字对白（含引号）不等，整段被 CLIP_DIALOGUE_MISMATCH 拒收。
    const dialogueLine = (text: string, speaker: string) => {
        const value = text.trim();
        const quoted = /^“[\s\S]*”$/.test(value);
        return `台词：${speaker ? `${speaker}：` : ""}${quoted ? value : `“${value}”`}`;
    };
    // 段内环境前缀记忆：首镜的完整环境句记为前缀，后续同前缀镜头只保留差异。
    const seenEnvPrefixes: string[] = [];
    return shots.map((s) => {
        const refs = noReferenceBindings ? [] : (s.references || []).filter((n) => Number.isFinite(n) && n > 0).map((n) => `参考图${n}`);
        const head = `${secText(s.startSec)}–${secText(s.endSec)}秒`;
        // 环境去重只作用于画面/动作/起幅三类（它们最容易被模型整段复述）；镜内运动/原文依据保留原文。
        const visual = dropRepeatedEnvPrefix(String(s.visual || ""), seenEnvPrefixes);
        const action = dropRepeatedEnvPrefix(String(s.action || ""), seenEnvPrefixes);
        const imagePrompt = dropRepeatedEnvPrefix(String(s.imagePrompt || ""), seenEnvPrefixes);
        // 首镜画面句作为环境基线：按中文标点（，。；）取前 2 个完整分句作为前缀，
        // 避免硬切字数把词截断（如「…湿滑石阶反着一点冷月光」被切成「…着一点冷月光」）。
        const baseline = String(s.visual || s.imagePrompt || "").trim();
        if (seenEnvPrefixes.length === 0 && baseline.length >= 24) {
            const clauses = baseline.split(/(?<=[，。；,;])/).filter(Boolean);
            // 前 3 个分句通常覆盖完整环境（地点+光线+地面），第 4 句起才是本镜人物/动作。
            const prefix = clauses.slice(0, 3).join("").trim();
            if (prefix.length >= 12) seenEnvPrefixes.push(prefix);
        }
        // 素材稿要把分镜的真实信息全交出去：只给「画面」一句时，写作模型只能复述这一句，
        // 起幅构图、镜内运动、原文依据全部丢失（ep1 的 32 字镜头就是这么来的）。
        // 字段顺序按写作模型的使用顺序：起幅 → 动作 → 镜内运动 → 原文依据。
        const parts = [
            s.camera && `运镜：${s.camera.trim()}`,
            visual && `画面：${visual}`,
            action && `动作：${action}`,
            imagePrompt && `起幅：${imagePrompt}`,
            s.videoPrompt && `镜内运动：${s.videoPrompt.trim()}`,
            s.sourceQuote && `原文依据：${s.sourceQuote.trim()}`,
        ].filter(Boolean) as string[];
        if (refs.length) parts.push(`参考：${refs.join("、")}`);
        const many = (s.dialogues || []).filter(d => typeof d?.text === "string" && d.text.trim());
        const spoken: WriterDialogue[] = many.length ? many : s.dialogue?.trim() ? [{ text: s.dialogue, speaker: s.speaker }] : [];
        const cues = writerDialogueCues(spoken, s);
        const lines = spoken.flatMap((d, i) => [dialogueLine(d.text, (d.speaker || "").trim()), cues[i]]);
        if (s.continuesDialogue) lines.unshift("Continuation: the previously cued line carries across this cut; do not repeat it.");
        if (!lines.length) lines.push("台词：绝对无台词");
        return `${head}｜${parts.join("；")}\n${lines.join("\n")}`;
    }).join("\n");
}

/** 参考图说明 header 的字符预算：每个参考图带有固定开销，避免正文挤占视频模型上限。 */
export function segmentPromptBudget(maxChars: number | undefined, referenceCount: number): number {
    if (!maxChars || maxChars <= 0) return 0;
    const header = Math.max(0, referenceCount) * 28 + 40;
    return Math.max(200, maxChars - header);
}

function firstFrameRule(input: SegmentWriterInput, noRefs = false): string {
    const look = noRefs ? "以已设定的角色形象为准" : "以参考图为准";
    if (input.tailFrameReference) return "沿用上一段末尾的人物位置、姿态、道具接触与动作进度；如需改变，先写清转变过程。尾帧是参考图，不是锁定首帧。";
    if (input.firstFrame) {
        return `请求会附带第${input.index}段视频的最后一帧作为本段首帧图（尾帧接续）。先写一句“首帧即第${input.index}段视频最后一帧”，再依据上一段结尾写清这一帧里每个人物的位置、朝向、姿态与道具接触，后续动作从这一帧自然延续；然后写渲染质感与画风、本段前中后段的视觉变化、明确禁止项（无额外滤镜噪点、无游戏 UI、无字幕水印、无全屏闪白等）`;
    }
    if (input.index > 0 && input.independent) {
        return "本段独立生成，没有首帧图：依据上一段结尾写清首帧画面里每个人物的位置、朝向、姿态与道具接触，人物外貌${look}；然后写渲染质感与画风、本段前中后段的视觉变化与明确禁止项";
    }
    return "本段是开场，没有首帧图：写清首帧画面里每个人物的位置、朝向、姿态与道具接触，人物外貌${look}；然后写渲染质感与画风、本段前中后段的视觉变化与明确禁止项";
}

/**
 * H3 六段式 user prompt：把素材稿/参考清单交给 LLM，要求按 MiniMax H3 原生 r2v 六段结构输出英文。
 * 与 ep2 已验证格式对齐，保证台词逐字、参考图编号、时间码不丢。
 */
/** One authoring request, with bounded relevant professional guidance. The
 * selected guide text is advisory; immutable local output/asset contracts win. */
export function directorMethodContext(input: SegmentWriterInput): string {
    const selected: Array<keyof NonNullable<SegmentWriterInput["directorMethods"]>> = ["shots", "performance", "model"];
    if (input.shots.length > 1 || input.tailFrameReference || input.previousEnding) selected.push("continuity");
    if (input.referenceLegend?.length) selected.push("assets");
    if (input.shots.some(shot => shot.features?.vfx === true || shot.features?.effects === true || shot.features?.combat === true || shot.features?.colossal === true)) selected.push("effects");
    return selected.map(module => {
        const body = input.directorMethods?.[module]?.trim();
        return body ? `<method name="${module}">\n${truncate(body, 1700)}\n</method>` : "";
    }).filter(Boolean).join("\n");
}

export function writerQualityWarnings(prompt: string, pictureCount: number): string[] {
    const warnings: string[] = [];
    const directions = noDialogue(prompt);
    const body = readH3PromptSection(directions, "detailed_description");
    const subjects = readH3PromptSection(directions, "subject_definitions");
    const declared = new Set([...subjects.matchAll(/<Subject\s+(\d+)>/giu)].map(m => Number(m[1])));
    const pictures = new Set([...subjects.matchAll(/<Picture\s+(\d+)>/giu)].map(m => Number(m[1])));
    const missing = Array.from({length: Math.max(0, pictureCount)}, (_,i)=>i+1).filter(n=>!pictures.has(n));
    if (missing.length) warnings.push(`主体定义未覆盖参考图 ${missing.join("、")}`);
    if (pictureCount > 0 && !declared.size) warnings.push("未标记明确 Subject 主体");
    const unresolved = [...new Set([...directions.matchAll(/<Subject\s+(\d+)>/giu)].map(m=>Number(m[1])).filter(n=>!declared.has(n)))];
    if (unresolved.length) warnings.push(`未定义 Subject ${unresolved.join("、")}`);
    const invalid = unknownReferenceTokens(prompt, pictureCount);
    if (invalid.length) warnings.push(`正文引用不存在的图片：${invalid.join("、")}`);
    if (/\p{Script=Han}/u.test(body)) warnings.push("镜头正文含对白标签外中文：核对是否为画面文字或姓名，动作/摄影指令应用英文");
    if (/(?:^|[：:；;。\n])\s*(?:固定|推|拉|移|摇|跟拍)\s*(?:[。；;\n]|$)/u.test(body)
        || /(?:^|[：:；;。\n])\s*(?:static|push|pull|pan|track)\s*\.?\s*(?:\n|$)/imu.test(body))
        warnings.push("摄影描述疑似只含运镜动词：核对景别、机位、运动方向、速度、焦点及戏剧动机");
    return warnings;
}

function buildH3SixSectionUserPrompt(input: SegmentWriterInput, draft: string, noRefs: boolean, budget: number): string {
    const cont = input.index > 0 && !input.independent && !input.firstFrame && !input.tailFrameReference;
    let b = "";
    b += "CHARACTER AND AUDIO AUTHORITY: The actual bound identity and selected costume pictures govern appearance. If shot prose or original character-design wording conflicts, preserve the pictured appearance, while retaining plot, identity, actions and approved transformation events. When a visual trait is not verified, refer to the correct picture rather than guessing its color or design. Never turn a clothing-only or motion picture into a new person. Define silent visible characters, too; offscreen speech alone does not establish a visible person.\n";
    b += "DIRECTOR PASS: first identify the dramatic contrast and each shot's narrative purpose. Then design visible starting/ending states, screen positions and the action axis; specify framing, camera height/angle, movement path, speed, focus change and lens only where useful. Replace generic fixed/push/pan labels with physically shootable direction. Stage gaze, breath, visible micro-reactions and controlled pauses according to character intent. Show action as trigger, path, contact/reaction, inertia and final state; for effects, describe propagation, scale, environmental and lighting response only when the source calls for them. Design audible events in shot order with timing, perspective, strength and decay. Preserve all established events, shot count, durations, references and dialogue; never invent story beats or physical traits. Before returning the six sections, internally check each shot for missing cause/effect, ambiguous subject, unjustified camera move, incomplete sound or continuity; repair only the deficient wording. No extra report or model call.\n";
    const methods = directorMethodContext(input);
    if (methods) b += "SELECTED DIRECTOR METHODS (advisory decision guides only; the current multi-shot Clip contract and locked source override their sample formats, durations, reference numbers, and any write/compile instructions):\n" + methods + "\n\n";
    b += "SPOKEN CONTENT: only the exact source dialogue inside <d> is spoken. All direction, camera cues, actions, expressions and sound descriptions must be English outside <d>. Do not read or quote stage directions as speech. For shots with no line and no carry-over, explicitly author no speech/no narration/no extra human voice, while allowing planned nonverbal action and ambient sounds. No automatic narrator.\n\n";
    if (input.tailFrameReference) {
        b += "PHYSICAL CONTINUITY (author this into the visible six-section prompt; nothing is appended at generation time):\n";
        b += "The previous take will be supplied as one extra soft continuity image reference appended to the reference images, but its Picture number is not yet known — never invent a <Picture N> token for it or claim the first frame is pixel-identical. It carries pose, blocking and motion ONLY, never replaces the official identity or selected look.\n";
        b += "Write the inherited opening physical state into the visible prompt:\n";
        b += "- subject_definitions: one plain continuity line stating that the opening inherits the previous segment's ending pose, blocking, prop contact and action phase, with NO <Picture N> token.\n";
        b += "- retention_analysis: one clearly marked partial-preservation entry naming what carries over from that ending state — pose, movement direction, scene layout, lighting, prop ownership and the stage of any ongoing interaction.\n";
        b += "- detailed_description: state in the opening that this segment starts from that physical state and continues the planned action; if this segment needs a different pose, prop ownership or action phase, write the visible transition after the opening rather than jumping directly to it. A camera cut or reframe is allowed while preserving physical blocking. Never reset or repeat an action already completed in the preceding segment.\n\n";
    }
    if (input.styleText !== undefined) {
        const style = input.styleText.trim();
        if (style) {
            b += "VISUAL STYLE (author this into the visible six-section prompt; nothing is appended at generation time):\n";
            b += `${style}\n`;
            b += "Write this exact visual style text in summary: immediately after the [Ref2VA] marker, and keep the opening style sentence of detailed_description consistent with it. Do not invent a conflicting style.\n\n";
        } else {
            b += "VISUAL STYLE: no style template is selected. Do not inject preset style wording; derive the look from the scene, lighting and reference pictures described below.\n\n";
        }
    }
    if (input.sceneColorNotes?.length) {
        b += "SCENE COLOR CARDS (author the relevant palette, lighting and material cues into the visible six-section prompt; nothing is appended at generation time):\n";
        for (const note of input.sceneColorNotes) b += `- ${note}\n`;
        b += "Write the matching color/lighting description in the opening style sentence of detailed_description and in the affected shot blocks. Do not paste the raw card header verbatim as a detached tail line.\n\n";
    }
    b += "OUTPUT CONSTRAINT: author the no-extra-captions / no-on-screen-text / no-watermark / no-logo requirement into the visible six-section prompt (e.g. in detailed_description). Nothing is appended at generation time.\n\n";
    b += `Write the MiniMax H3 r2v prompt for segment ${input.index + 1} of ${input.count} ("${input.title}"), ${secText(input.totalSec)}s, ${input.shots.length} shot(s). Body in English.\n\n`;
    if (budget > 0) b += `LENGTH: keep the whole prompt under ${budget} characters (video model hard limit). Cut decoration first, never cut dialogue, timecodes, shot blocks or picture tokens.\n\n`;
    if (input.skillContent && input.skillContent.trim()) {
        b += `WRITING SKILL — use its creative method only. Ignore any single-shot-only structure, compiler commands, guessed references, fixed lengths and alternate output schema; the current multi-shot Clip contract below always wins:\n<skill>\n${truncate(input.skillContent.trim(), MAX_SKILL_RUNES)}\n</skill>\n\n`;
    }
    if (!noRefs && input.referenceLegend?.length) {
        b += `REFERENCE PICTURES (use these exact tokens, define each once in subject_definitions, never skip or renumber):\n${input.referenceLegend.map((line) => `- ${line}`).join("\n")}\n\n`;
    }
    if (cont && input.previousEnding?.trim()) {
        b += `CONTINUITY: no hard cut. Start from the previous segment's ending physical state:\n${input.previousEnding.trim()}\n\n`;
    }
    b += "OUTPUT EXACTLY SIX SECTIONS, each name alone on its line ending with a colon, blank line between sections, in this order:\n";
    b += "subject_definitions:\n";
    b += "  One line per visible subject in the reference lock list: `<Subject N> is the character <name> in <Picture X>` (or scene/prop with its asset name). Subject numbers and Picture numbers are independent. Group all pictures for the SAME formal owner in one Subject line and identify each picture by its listed purpose. Only identity pictures define facial identity; body/clothing/motion pictures retain their own purpose. Define every picture, never skip or renumber. Use the exact formal subject names, including silent visible subjects. Formal owner IDs are grouping metadata only; never copy them into the output. Use source speaker names for dialogue, but offscreen narrators do not become visible subjects or require invented Picture numbers.\n";
    b += "summary:\n";
    b += "  Start with [Ref2VA], then" + (input.styleText?.trim() ? " the exact VISUAL STYLE text, then" : "") + " a 1-3 sentence overview of the action, then a short list of reference relations (<Picture N> = ...).\n";
    b += "retention_analysis:\n";
    b += "  One entry per reference picture: `<Picture N> (shots):` then fully_preserved | partially_preserved and one line saying what stays fixed vs what follows the action" + (input.tailFrameReference ? ", plus the authored physical-state continuity entry described above" : "") + ".\n";
    b += "detailed_description:\n";
    b += "  Style sentence first" + (input.styleText?.trim() ? " (consistent with VISUAL STYLE)" : "") + (input.tailFrameReference ? ", then the authored opening physical-state continuity sentence" : "") + ". Use these exact line-start content slots in order: " + input.shots.map((_, i) => `[Shot ${i + 1}]`).join(", ") + ". After each label supply only in-shot framing, placement, lighting, micro-actions, camera motion, and every spoken line in official H3 form `<Subject N> (S1) says with <voice>: <d>[Chinese] exact line</d>`. The application inserts shot windows from the formal storyboard. Do not supply a second shot range or cut instruction. Preserve the dialogue from the source draft.\n";
    b += "overall_soundscape:\n";
    b += "  Ambient and action sounds, concrete and audible, in English. No additional spoken words or narration; do not repeat dialogue in this section.\n";
    b += "non_diegetic_music:\n";
    b += "  Music cue or N/A.\n\n";
    b += "HARD RULES:\n";
    b += "1. Dialogue: copy every Chinese line verbatim from the source draft's 台词 lines, in order, wrapped as <d>[Chinese] exact line</d> and attributed to a locked subject as `<Subject N> (S1) says with <voice>: <d>[Chinese] exact line</d>`. Never rewrite, add, drop or translate the spoken words. Any quotation marks carried by the source line are part of the line and stay inside <d>.\n";
    b += "Speech cues use the Clip clock. Carry authored onset/end and full delivery into detailed_description. For unmarked timing, begin early and reserve the indicated release before the next line or cut. Trim lead-in silence, gasps and trailing action first; never shorten words to fit. Put timing and delivery outside <d>. Preserve a cross-cut line once, without restarting at the cut.\n";
    b += "2. Write within each source window; never add, remove, split, merge or reorder its content slots.\n";
    b += "3. Reference tokens: use only the picture numbers listed above; write <Picture N>, never 参考图N.\n";
    b += noRefs
        ? "4. No reference pictures are bound: do NOT write <Picture N> or any picture token; describe looks from the established character design.\n"
        : "4. Every listed reference picture must be defined in subject_definitions and used consistently by its number.\n";
    b += "5. Output ONLY the six plain-text sections. No markdown, no code block, no Chinese section names, no explanation. Write all six sections to the very end (subject_definitions through non_diegetic_music) in this single reply — never stop early, never emit any placeholder token such as [detailed_description_placeholder] or any *_placeholder literal; a placeholder or a missing section is a failed draft, not a valid ending. If length is tight, shorten each section's wording, but always emit all six section names with real content (non_diegetic_music may be N/A).\n";
    if (input.style || input.cameraMotion) {
        b += `\nPERFORMANCE / CAMERA: ${nonEmpty(input.style, "")} ${nonEmpty(input.cameraMotion, "")}\n`;
    }
    b += `\nSOURCE DRAFT (seconds, shots, dialogue — preserve verbatim):\n${draft}\n`;
    return b;
}

/** 撰写提示词（system 固定，user 含格式与本段素材）。outputFormat 决定素材稿或 H3 六段式。 */
export function buildSegmentWriterPrompt(input: SegmentWriterInput): { system: string; user: string } {
    const noRefs = Boolean(input.noReferenceBindings);
    const draft = buildSegmentDraft(input.shots, noRefs);
    const budget = segmentPromptBudget(input.maxChars, noRefs ? 0 : (input.referenceCount || 0));
    // 默认输出 H3 六段式（唯一交付格式，见上方 outputFormat 注释）：缺省与显式 h3-six-section 都走这里；
    // 只有显式 "material" 才落到下方旧中文素材稿模板。所选写作技能仍随 user 一起下发并在六段式里优先。
    if (input.outputFormat !== "material") {
        return { system: H3_SIX_SECTION_SYSTEM, user: buildH3SixSectionUserPrompt(input, draft, noRefs, budget) };
    }
    let b = "";
    b += `请为第 ${input.index + 1} 段（全集共 ${input.count} 段）撰写完整视频提示词。本段 ${secText(input.totalSec)} 秒，${input.shots.length} 个镜头。\n\n`;
    if (budget > 0) b += `【篇幅】全文不超过 ${budget} 个字符（含标点、空格与换行）。这是视频模型的硬上限，超出会被拒绝；宁可写短，不要写满。\n\n`;
    if (input.skillContent && input.skillContent.trim()) {
        b += `【写作技能：${input.skillName || "视频提示词写作"}】\n遵循下面的写作方法与结构；下方【输出格式】作补充，篇幅与硬性规则始终适用。\n<skill>\n${truncate(input.skillContent.trim(), MAX_SKILL_RUNES)}\n</skill>\n\n`;
    }
    b += `【表演与运镜】\n${nonEmpty(input.style, "人物表演自然，情绪变化落在线条与呼吸上，不摆拍")}\n${nonEmpty(input.cameraMotion, "运镜有明确动机，稳而有分寸")}\n禁止：面无表情、表情僵硬、眼神呆滞、只动嘴不动脸、朗读腔或播音腔、人物像摆拍一样站着不动。\n\n`;
    if (!noRefs && input.referenceLegend?.length) {
        b += `【参考图清单】\n${input.referenceLegend.map((line) => `- ${line}`).join("\n")}\n只能使用上面列出的参考图编号，素材稿「参考：参考图N」里的 N 必须来自这份清单。\n\n`;
    }
    b += "【输出格式】严格按以下结构与顺序书写，栏目名原样保留：\n";
    if (input.index > 0 && !input.independent && !input.firstFrame) {
        b += `严格从第${input.index}段视频末尾的实际站位、朝向、动作和情绪状态继续，不重新摆位\n`;
    }
    b += `第${input.index + 1}段视频《${input.title}·点题副标题》——一句话概括本段的戏剧转折\n`;
    b += `${secText(input.totalSec)}秒｜${nonEmpty(input.aspectRatio, "9:16")}｜${nonEmpty(input.artStyle, "写实电影感")}｜${nonEmpty(input.language, "中文")}对白｜无字幕｜${input.shots.length}个主镜头\n\n`;
    b += `【视觉与首帧】\n${firstFrameRule(input, noRefs)}；${noRefs ? "外貌服装以已设定的角色形象为准，不要复述完整外貌" : "外貌服装以参考图为准，不要复述完整外貌"}。\n\n`;
    b += `【场景布局、人物站位与机位轴线】\n空间锁定（场景名${noRefs ? "" : "并标注参考图编号"}）；主戏剧轴线与画面左右关系；人物从哪走到哪；不越轴、不穿模。\n\n`;
    b += `【角色、手部、衣物和道具归属】\n每个出场角色一行：姓名${noRefs ? "" : "（参考图N）"} + 一句识别特征 + 本段情绪状态与变化；道具${noRefs ? "" : "（参考图N）"}写清在谁的哪只手。\n\n`;
    b += "【道具与物理时空规则】\n只写本段关键道具、特效与物理现象及时间码；没有就写一句本段的动作约束。\n\n";
    b += "【光源与声音】\n光源一句；“声线规格”逐个写说话角色的音色与本段情绪下的说话方式；环境音与关键音效标注时间码。\n\n";
    b += "然后每个镜头一块，镜头之间空一行：\n【起—止秒｜镜头一：四字镜头名·点题】\n焦段 + 景别，运镜方式（方向、速度与动机）。\n起—止：按 2–3 秒切成时间片，逐片写清动作、面部表情变化、肢体反应与镜头运动。\n角色名（此刻的情绪 + 说话方式）：“台词”。台词前写开口前的表情反应，说完写听者的反应。每个镜头写动作音或环境音。\n\n";
    if (input.index < input.count - 1 && !input.independent) {
        b += `最后一个镜头的末0.5秒动作收住、镜头停稳，写清此刻每个人物的位置、朝向和情绪状态，作为第${input.index + 2}段的接续起点；人物保留呼吸、眨眼等细微动态，不要写“全场凝固”“完全静止”“硬定格”。\n`;
    }
    b += "\n【硬性规则】\n";
    b += "1. 时间码精确到 0.01 秒，从 00.00 连续覆盖到本段结束，每个镜头的起止与素材稿完全一致，不得增删镜头。\n";
    b += "2. 台词逐字使用素材稿中的台词，不得改写、增加或删减；没有台词的镜头写“绝对无台词”。\n";
    b += noRefs
        ? "3. 只使用素材稿中的角色、道具与场景，首次出现只写姓名；本段没有绑定任何参考图，禁止出现“参考图”字样或任何参考图编号（含“参考图1”“参考图1-5”这类写法），外貌服装以已设定的角色形象为准，不要编造冲突外貌。\n"
        : "3. 只使用素材稿中的角色、道具与场景，首次出现写“名称（参考图N）”，编号严格用素材稿给出的编号；外貌以参考图为准，不要编造冲突外貌。\n";
    b += "4. 对白由视频模型直接生成声音与口型：每句台词标明说话人情绪与说话方式，并写出说话时的面部表情；不要另写配音或字幕要求。\n";
    b += "5. 每个镜头的动作必须是镜头能拍到的可见动作，内心活动改写为表情、眼神和肢体反应；每个时间片都要有人在动。\n";
    b += "6. 直接输出提示词正文，格式说明里的括号与描述性文字不要输出。\n";
    if (budget > 0) b += `7. 全文不超过 ${budget} 个字符；写不下时依次删减：重复画风与禁止项、与镜头块重复的站位服装描述、堆叠修饰词；镜头块、时间码、台词、${noRefs ? "表演描写" : "参考图编号与表演描写"}不能删。\n`;
    if (input.previousEnding && input.previousEnding.trim()) b += `\n【上一段结尾】\n${input.previousEnding.trim()}\n`;
    b += `\n【本段素材稿】\n${draft}\n`;
    return { system: SEGMENT_WRITER_SYSTEM, user: b };
}

/** 精简 H3 六段式提示词（超上限时用）：保留六段名、台词、时间码、Picture 编号，只压描述。 */
export function buildH3SixSectionCondensePrompt(text: string, maxChars: number): string {
    const target = Math.max(1, Math.floor(maxChars * 0.9));
    return `This MiniMax H3 six-section prompt has ${Array.from(text).length} characters and exceeds the video model limit of ${maxChars}. Condense to about ${target} characters, never exceed ${maxChars}.\n\n` +
        "KEEP EXACTLY:\n1. The six section names (subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music) each on its own line with colon.\n" +
        "2. Every shot block [Shot K] with its start-end timecodes; do not add/remove/merge shots.\n" +
        "3. Every dialogue line verbatim inside its <d>[Chinese] ...</d> wrapper with the <Subject N> (S1) attribution; keep its speech onset, end, delivery and release cue.\n" +
        "4. Every <Picture N> token unchanged.\n" +
        "5. Authored visual style wording in summary:, authored scene color/lighting wording in detailed_description, authored no-extra-caption/no-watermark/no-logo constraint, and any authored physical-state continuity wording in subject_definitions / retention_analysis / detailed_description; none of them are re-injected at generation time.\n\n" +
        "CUT FIRST: repeated style/lighting phrases, redundant adjectives, description overlapping between sections. Do not change the plot or add content.\n\n<prompt>\n" + text.trim() + "\n</prompt>\n";
}

/** 精简提示词（超上限时用，不截断）。六段式成稿应改用 buildH3SixSectionCondensePrompt 保留六段名与 <d> 对白协议。 */
export function buildSegmentCondensePrompt(text: string, maxChars: number, noReferenceBindings = false): string {
    const target = Math.max(1, Math.floor(maxChars * 0.9));
    return `下面这段视频提示词共 ${Array.from(text).length} 个字符，超过视频模型上限 ${maxChars} 个字符（含标点、空格与换行）。请精简到 ${target} 个字符左右，绝对不能超过 ${maxChars} 个字符。\n\n` +
        "【必须原样保留】\n1. 第一行承接说明、段标题行与参数行。\n2. 所有栏目名与镜头块及起止时间码；不得增删合并镜头。\n3. 每一句台词逐字保留，说话人、情绪与说话方式保留。\n" +
        (noReferenceBindings
            ? "4. 不得出现“参考图”字样或任何参考图编号；外貌服装以已设定的角色形象为准。\n"
            : "4. 每个“参考图N”编号写法不变。\n") +
        "5. 表情、眼神、肢体反应与运镜描写（可压缩措辞，不能删）。\n\n" +
        "【优先删减】\n1. 重复的画风、质感与禁止项只留一处。\n2. 栏目里与镜头块重复的站位、服装、外貌、光线。\n3. 堆叠形容词与同义反复。\n\n不要新增内容，不要改写剧情。\n\n<prompt>\n" + text.trim() + "\n</prompt>\n";
}

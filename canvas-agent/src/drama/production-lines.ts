// 台词单数据源治理：源稿（shots.dialogues + utterances/utterance_refs）是正式 Clip 台词的唯一真源，
// Clip 提示词承载本段对白的成稿。本模块只做纯计算（提取 <d> 对白、按段组装源稿台词、双向对账、补丁计划），
// 不做任何读写——读写由 production-tools.ts 的 executeProductionTool 编排现有工具完成。

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : []);
const str = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));
const countOccurrences = (text: string, needle: string) => (needle ? text.split(needle).length - 1 : 0);

/**
 * 从 Clip 正文提取全部 <d>[Chinese]…</d> 对白文本。
 * 按起止标签逐段扫描：内层文本不得出现裸 `<`/`>`（嵌套 <d> 视为损坏，跳过该段并计数），
 * 避免非贪婪匹配把跨段文本吞成一句。返回原文（不 trim 内层，仅剥 [Chinese] 前缀与首尾空白在比较层做）。
 */
export function extractClipDialogues(prompt: unknown): { lines: string[]; malformed: number } {
    const text = typeof prompt === "string" ? prompt : "";
    const lines: string[] = [];
    let malformed = 0;
    // Count unmatched/nested markup even when a complete pair could not be captured.
    let depth = 0, start = 0, nested = false;
    for (const token of text.matchAll(/<d>|<\/d>/g)) {
        if (token[0] === "<d>") {
            if (depth++ === 0) { start = token.index + token[0].length; nested = false; }
            else nested = true;
        } else if (!depth) malformed++;
        else if (--depth === 0) {
            const inner = text.slice(start, token.index);
            const words = inner.replace(/^\[Chinese\]\s*/, "");
            if (nested || /[<>]/.test(inner) || !words.trim()) malformed++;
            else lines.push(words);
        }
    }
    if (depth) malformed++;
    return { lines, malformed };
}

export interface SourceLine { shotId: string; kind: "spoken" | "os"; speaker: string; text: string; source: "dialogues" | "utterance" }

function utteranceById(source: Row) {
    return new Map(rows(source.utterances).map((u) => [str(u.id), u]));
}

/**
 * 按段组装源稿侧台词：遍历段内 shots，dialogues[] 为准；utterance_refs 命中的 utterances
 * 按 voiceover 区分出声/OS 并补 dialogues 缺失句（去重：同 shot 同文本只留一条，dialogues 优先）。
 */
export function sourceLinesForSegment(source: Row, segment: Row): SourceLine[] {
    const shotById = new Map(rows(source.shots).map((s) => [str(s.id), s]));
    const utterances = utteranceById(source);
    const out: SourceLine[] = [];
    const seen = new Set<string>();
    const push = (line: SourceLine) => {
        const key = `${line.shotId}\u0000${line.text}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push(line);
    };
    for (const shotId of rows(segment.shot_ids).length ? segment.shot_ids.map(String) : []) {
        const shot = shotById.get(shotId);
        if (!shot) continue;
        for (const d of rows(shot.dialogues)) {
            const text = str(d.text).trim();
            if (text) push({ shotId, kind: "spoken", speaker: str(d.speaker), text, source: "dialogues" });
        }
        for (const ref of rows(shot.utterance_refs)) {
            const u = utterances.get(str(ref.utteranceId));
            if (!u) continue;
            const text = str(u.text).trim();
            if (!text) continue;
            push({ shotId, kind: u.voiceover === true ? "os" : "spoken", speaker: str(u.speakerName || u.speakerSubjectId), text, source: "utterance" });
        }
    }
    return out;
}

/** 某 shot 当前经 utterance_refs 引用的 utterances（补丁工具组装 set_director_shot_utterances 时保全已有行用）。 */
export function shotUtterances(source: Row, shot: Row) {
    const utterances = utteranceById(source);
    return rows(shot.utterance_refs).flatMap((ref) => {
        const u = utterances.get(str(ref.utteranceId));
        return u ? [{ utteranceId: str(u.id), speakerSubjectId: u.speakerSubjectId ? str(u.speakerSubjectId) : undefined, speakerName: u.speakerName ? str(u.speakerName) : undefined, text: str(u.text), delivery: typeof u.delivery === "string" ? u.delivery : undefined, voiceover: u.voiceover === true, localStartFrame: Number(ref.localStartFrame), localEndFrame: Number(ref.localEndFrame) }] : [];
    });
}

/** 说话人写法参照：该 shot 现有 dialogues 的 speaker 写法集合（set_director_shot_utterances 用 speakerName 时与之对齐）。 */
export function shotSpeakerNames(shot: Row): string[] {
    return [...new Set(rows(shot.dialogues).map((d) => str(d.speaker).trim()).filter(Boolean))];
}

export interface SegmentAudit {
    segmentId: string;
    clipNumber: number | null;
    consistent: boolean;
    sourceLines: SourceLine[];
    clipLines: string[];
    malformedClipDialogues: number;
    /** 源稿有、Clip 缺（逐句定位到 shot） */
    missingInClip: Array<{ shotId: string; kind: string; text: string }>;
    /** Clip 有、源稿无 */
    extraInClip: string[];
    /** 新旧关键句计数：oldText/newText 在源稿各字段与 Clip 正文中的出现次数（对账工具可不传） */
    counts?: { oldText: number; newText: number };
}

const normLine = (text: string) => text.trim();

export function auditSegment(opts: { segment: Row; clipNumber: number | null; source: Row; clipPrompt: string | undefined; oldText?: string; newText?: string }): SegmentAudit {
    const sourceLines = sourceLinesForSegment(opts.source, opts.segment);
    const extracted = opts.clipPrompt === undefined ? { lines: [] as string[], malformed: 0 } : extractClipDialogues(opts.clipPrompt);
    const clipLines = extracted.lines.map(normLine).filter(Boolean);
    // 多重集合比对：同句在源稿出现 N 次，Clip 侧也须出现 N 次。
    const remaining = new Map<string, number>();
    for (const line of clipLines) remaining.set(line, (remaining.get(line) || 0) + 1);
    const missingInClip: SegmentAudit["missingInClip"] = [];
    for (const line of sourceLines) {
        const n = remaining.get(normLine(line.text)) || 0;
        if (n > 0) remaining.set(normLine(line.text), n - 1);
        else missingInClip.push({ shotId: line.shotId, kind: line.kind, text: line.text });
    }
    const extraInClip = [...remaining.entries()].flatMap(([text, n]) => Array.from({ length: n }, () => text));
    const shotById = new Map(rows(opts.source.shots).map((s) => [str(s.id), s]));
    const shotNeedleCount = (needle?: string) => {
        if (!needle) return 0;
        let total = 0;
        const inSegment = new Set(rows(opts.segment.shot_ids).map(String));
        for (const shot of rows(opts.source.shots).filter((s) => inSegment.has(str(s.id)))) {
            for (const field of ["dialogues", "utterance_refs", "sourceQuote", "videoPrompt", "action", "visual", "imagePrompt"] as const) {
                const value = shot[field];
                if (typeof value === "string") total += countOccurrences(value, needle);
                else if (Array.isArray(value)) total += countOccurrences(JSON.stringify(value), needle);
            }
        }
        for (const u of rows(opts.source.utterances)) {
            const refs = rows((opts.source.shots as Row[]).find((s) => inSegment.has(str(s.id)))?.utterance_refs);
            void refs;
            if (rows(opts.segment.shot_ids).some((id) => rows(shotById.get(String(id))?.utterance_refs).some((r) => str(r.utteranceId) === str(u.id)))) total += countOccurrences(str(u.text), needle);
        }
        return total;
    };
    return {
        segmentId: str(opts.segment.id),
        clipNumber: opts.clipNumber,
        consistent: opts.clipPrompt !== undefined && missingInClip.length === 0 && extraInClip.length === 0 && extracted.malformed === 0,
        sourceLines,
        clipLines,
        malformedClipDialogues: extracted.malformed,
        missingInClip,
        extraInClip,
        ...(opts.oldText || opts.newText ? { counts: { oldText: shotNeedleCount(opts.oldText), newText: shotNeedleCount(opts.newText) } } : {}),
    };
}

export type LinePatchHit = "HIT" | "MISS" | "AMBIGUOUS";
export interface LinePatchLineInput {
    shotId: string;
    kind: "spoken" | "os";
    speakerName?: string;
    oldText?: string;
    newText: string;
    localStartFrame?: number;
    localEndFrame?: number;
    alsoPatchFields?: string[];
}
export interface PlannedLinePatch {
    index: number;
    shotId: string;
    kind: "spoken" | "os";
    hit: LinePatchHit;
    status: "planned" | "rejected";
    reason?: string;
    /** spoken：patch_director_source 的 patch（dialogues 全量 + 同步替换的字段） */
    sourcePatch?: Record<string, unknown>;
    /** os：set_director_shot_utterances 的完整 utterances 数组（含保全的已有出声行） */
    utterances?: Array<Record<string, unknown>>;
    fieldCounts: Record<string, { oldText: number; newText: number }>;
}

const DEFAULT_ALSO_PATCH = ["sourceQuote", "videoPrompt", "action"];

function replaceAll(text: string, oldText: string, newText: string) {
    return oldText ? text.split(oldText).join(newText) : text;
}

/**
 * 纯计划：按 lines 逐条对当前源稿快照做命中判定与 op 组装（不写库）。
 * - spoken：oldText 必须在该 shot 的 dialogues 文本中唯一命中（0→MISS，多→AMBIGUOUS）；
 *   生成 patch_director_source(dialogues+同步字段)，同步后全字段旧词计数必须为 0 才 planned。
 * - os：走 set_director_shot_utterances，voiceover:true + speakerName；同 shot 已有行（含出声）
 *   原样带回同一数组（出声行靠后帧段由原帧窗决定，不在此改动），帧窗须落在 duration_frames 内。
 */
export function planLinePatches(source: Row, lines: LinePatchLineInput[]): PlannedLinePatch[] {
    const shotById = new Map(rows(source.shots).map((s) => [str(s.id), s]));
    const results: PlannedLinePatch[] = [];
    const writesByShot = new Map<string, number>();
    for (const line of lines) writesByShot.set(line.shotId, (writesByShot.get(line.shotId) || 0) + 1);
    lines.forEach((line, index) => {
        const shot = shotById.get(line.shotId);
        const base = { index, shotId: line.shotId, kind: line.kind, fieldCounts: {} as PlannedLinePatch["fieldCounts"] };
        if (!shot) { results.push({ ...base, hit: "MISS", status: "rejected", reason: `SHOT_NOT_FOUND: ${line.shotId}` }); return; }
        if ((writesByShot.get(line.shotId) || 0) > 1) {
            results.push({ ...base, hit: "AMBIGUOUS", status: "rejected", reason: "MULTIPLE_WRITES_FOR_SHOT: 同一镜头的多句修改请使用完整镜头对白编辑，避免多次覆盖" });
            return;
        }
        const also = line.alsoPatchFields ?? DEFAULT_ALSO_PATCH;
        const countField = (field: string, oldText: string, newText: string, value: unknown) => {
            const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
            base.fieldCounts[field] = { oldText: countOccurrences(text, oldText), newText: countOccurrences(text, newText) };
        };
        if (line.kind === "spoken") {
            const oldText = line.oldText || "";
            const dialogues = rows(shot.dialogues);
            const hits = dialogues.filter((d) => str(d.text) === oldText).length;
            if (source.prompt_assembly?.version === 2 || rows(shot.utterance_refs).length > 0) {
                results.push({ ...base, hit: "MISS", status: "rejected", reason: "STRUCTURED_DIALOGUE_EDIT_REQUIRED: 请通过 set_director_shot_utterances 编辑结构化对白，保留跨镜切字和时间窗" });
                return;
            }
            const totalHits = hits;
            for (const field of ["dialogues", ...also]) countField(field, oldText, line.newText, field === "dialogues" ? JSON.stringify(dialogues) : shot[field]);
            if (!oldText) { results.push({ ...base, hit: "MISS", status: "rejected", reason: "OLD_TEXT_REQUIRED: spoken 须传 oldText" }); return; }
            if (totalHits === 0) { results.push({ ...base, hit: "MISS", status: "rejected", reason: `OLD_TEXT_NOT_FOUND: 「${oldText}」未命中该 shot 台词` }); return; }
            if (totalHits > 1) { results.push({ ...base, hit: "AMBIGUOUS", status: "rejected", reason: `OLD_TEXT_AMBIGUOUS: 「${oldText}」命中 ${totalHits} 次，要求唯一命中` }); return; }
            const nextDialogues = dialogues.map((d) => str(d.text) === oldText ? { speaker: str(d.speaker), text: line.newText } : { speaker: str(d.speaker), text: str(d.text) });
            const patch: Record<string, unknown> = nextDialogues.length ? { dialogues: nextDialogues } : {};
            for (const field of also) {
                const value = shot[field];
                if (typeof value === "string" && value.includes(oldText)) patch[field] = replaceAll(value, oldText, line.newText);
            }
            // 同步替换后全字段旧词计数必须为 0（含 visual/imagePrompt 等未同步字段也计入校验口径）
            const leftover: string[] = [];
            for (const field of ["dialogues", "sourceQuote", "videoPrompt", "action", "visual", "imagePrompt"] as const) {
                const after = field in patch ? JSON.stringify(patch[field]) : typeof shot[field] === "string" ? shot[field] : JSON.stringify(shot[field] ?? "");
                if (countOccurrences(after, oldText) > 0) leftover.push(field);
            }
            if (leftover.length) { results.push({ ...base, hit: "HIT", status: "rejected", reason: `OLD_TEXT_REMAINS: 同步替换后旧词仍残留在 ${leftover.join(",")}（alsoPatchFields 需覆盖这些复述字段）` }); return; }
            const planned: PlannedLinePatch = { ...base, hit: "HIT", status: "planned", sourcePatch: patch };
            results.push(planned);
            return;
        }
        // os 内心独白
        const duration = Number(shot.duration_frames || 0);
        const start = line.localStartFrame, end = line.localEndFrame;
        if (start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > duration) {
            results.push({ ...base, hit: "MISS", status: "rejected", reason: `FRAME_WINDOW_INVALID: OS 帧窗须满足 0<=start<end<=duration_frames(${duration})` });
            return;
        }
        const speakerName = (line.speakerName || "").trim();
        if (!speakerName) { results.push({ ...base, hit: "MISS", status: "rejected", reason: "SPEAKER_NAME_REQUIRED: OS 须传 speakerName（与该 shot 现有 dialogues 说话人写法对齐）" }); return; }
        const existing = shotUtterances(source, shot).map((u) => ({
            ...(u.utteranceId ? { utteranceId: u.utteranceId } : {}),
            ...(u.speakerSubjectId ? { speakerSubjectId: u.speakerSubjectId } : { speakerName: u.speakerName || speakerName }),
            text: u.text, ...(u.delivery ? { delivery: u.delivery } : {}), voiceover: u.voiceover, localStartFrame: u.localStartFrame, localEndFrame: u.localEndFrame,
        }));
        const spokenRows = existing.filter((u) => u.voiceover === false);
        const osRow = { speakerName, text: line.newText, voiceover: true, localStartFrame: start, localEndFrame: end };
        // 已有出声行必须保留在同一数组（靠其原帧窗，不覆盖）；OS 新行追加在前段帧窗，二者帧窗不得重叠由调用方帧窗保证，后端再校验
        const utterances = [...existing.filter((u) => u.voiceover === true), osRow, ...spokenRows];
        base.fieldCounts.dialogues = { oldText: countOccurrences(JSON.stringify(rows(shot.dialogues)), line.oldText || ""), newText: countOccurrences(JSON.stringify(rows(shot.dialogues)), line.newText) };
        results.push({ ...base, hit: "HIT", status: "planned", utterances });
    });
    return results;
}

/** 分段选择：clipNumbers（1 基当前页序号）与 segmentIds 二选一或并集；都空 = 全部段。 */
export function selectSegments(source: Row, opts: { clipNumbers?: number[]; segmentIds?: string[] }): Row[] {
    const segments = rows(source.segments);
    const wantedIds = new Set(opts.segmentIds || []);
    const wantedNumbers = new Set(opts.clipNumbers || []);
    if (!wantedIds.size && !wantedNumbers.size) return segments;
    return segments.filter((segment, index) => wantedIds.has(str(segment.id)) || wantedNumbers.has(index + 1));
}

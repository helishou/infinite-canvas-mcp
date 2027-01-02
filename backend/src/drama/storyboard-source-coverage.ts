/** Episode-owned prose coverage. Exact source spans are evidence of textual
 * coverage, not proof that semantic actions were faithfully staged or rendered. */
import type { ChapterBeat, ChapterScenePlan } from "@basketikun/canvas-agent/drama/chapter-storyboard";
import type { ChapterDemandRef } from "@basketikun/canvas-agent/drama/chapter-demand";

export type SourceSpan = { start: number; end: number; text: string };
type Chapter = { id?: unknown; body?: unknown };

/** Whole chapters may deliberately be assigned to two episodes. Never treat a
 * shared chapter as an owned interval, or auto-film both episodes identically. */
export function episodeOwnsSource(episodeId: string, chapters: Chapter[], episodes?: unknown): boolean {
    const ids = chapters.map(chapter => typeof chapter.id === "string" ? chapter.id : "");
    if (!ids.length || ids.some(id => !id) || new Set(ids).size !== ids.length
        || chapters.some(chapter => typeof chapter.body !== "string" || !chapter.body.trim())) return false;
    if (ids.length === 1 && ids[0] === `episode-source:${episodeId}`) return true;
    if (!Array.isArray(episodes) || !episodes.length) return false;
    const own = episodes.filter(row => row?.id === episodeId);
    if (own.length !== 1 || !Array.isArray(own[0].chapterIds)
        || own[0].chapterIds.length !== ids.length || !ids.every(id => own[0].chapterIds.includes(id))) return false;
    return episodes.every(row => row && typeof row.id === "string" && Array.isArray(row.chapterIds)
        && (row.id === episodeId || row.chapterIds.every((id: unknown) => !ids.includes(String(id)))));
}

/** Split at natural phrase/sentence boundaries outside quoted dialogue.
 * Exact contiguous UTF-16 offsets preserve repeated source occurrences. A
 * single long unsplittable phrase is kept intact rather than losing words. */
export function sourceSpans(source: string, maxChars: number): SourceSpan[] {
    const spans: SourceSpan[] = [];
    const limit = Math.max(20, Math.floor(maxChars));
    const punctuation = /[。！？!?；;\r\n]/u;
    const clause = /[，、,]/u;
    const pairs = new Map([["“", "”"], ["「", "」"], ["『", "』"], ['"', '"']]);
    const quotes: string[] = [];
    let start = 0, safeEnd = -1, end = 0;
    const emit = (at: number) => {
        if (at <= start) return;
        const text = source.slice(start, at);
        spans.push({ start, end: at, text });
        start = at; safeEnd = -1;
    };
    for (const ch of source) {
        end += ch.length;
        if (quotes.at(-1) === ch) quotes.pop();
        else if (pairs.has(ch)) quotes.push(pairs.get(ch)!);
        if (!quotes.length && (punctuation.test(ch) || clause.test(ch))) {
            const previous = safeEnd;
            if (end - start > limit && previous > start) emit(previous);
            safeEnd = end;
            if (end - start >= limit && punctuation.test(ch)) emit(end);
        }
    }
    emit(source.length);
    // A whitespace-only tail cannot become a shot requirement; keep its exact
    // bytes attached to an adjacent range instead.
    for (let i = spans.length - 1; i >= 0 && spans.length > 1; i--) {
        if (spans[i].text.trim()) continue;
        if (i > 0) {
            spans[i - 1].end = spans[i].end;
            spans[i - 1].text += spans[i].text;
        } else {
            spans[1].start = spans[0].start;
            spans[1].text = spans[0].text + spans[1].text;
        }
        spans.splice(i, 1);
    }
    return spans.filter(span => span.text.trim());
}

const nonText = /^[\s\p{P}]*$/u;
const semanticText = (s: string) => s.replace(/[\s\p{P}]/gu, "");

export type SourceCoverageDiagnostic = {
    batchIndex: number; sourceOffset: number; quote: string; kind: "character" | "prop"; id: string; name: string;
};

function fail(message: string): never {
    throw new Error(`STORYBOARD_SOURCE_COVERAGE: ${message}`);
}

/** Do not let the permissive compatibility parser silently drop made-up IDs
 * from a new source-scoped reply. Its output declares visible, offscreen and
 * prop IDs directly; names in a speech quote never become image references. */
export function assertSourceScopedReply(raw: Record<string, unknown>, scenes: ChapterScenePlan[],
    refs: { characterRefs?: ChapterDemandRef[]; propRefs?: ChapterDemandRef[] }) {
    const rawScenes = Array.isArray(raw.scenes) ? raw.scenes : [];
    if (rawScenes.length !== scenes.length) fail("场次结构与回包不一致");
    const allowed = {
        character_ids: new Set((refs.characterRefs || []).map(r => r.id)),
        offscreen_character_ids: new Set((refs.characterRefs || []).map(r => r.id)),
        prop_ids: new Set((refs.propRefs || []).map(r => r.id)),
    };
    for (const [sceneIndex, scene] of scenes.entries()) {
        const rawBeats = rawScenes[sceneIndex]?.beats;
        if (!Array.isArray(rawBeats) || rawBeats.length !== scene.beats.length) fail(`第 ${sceneIndex + 1} 场存在无画面镜头`);
        for (const [i, beat] of scene.beats.entries()) {
            const item = rawBeats[i] || {};
            for (const [field, whitelist] of Object.entries(allowed)) {
                if (!Array.isArray(item[field]) || item[field].some((id: unknown) => typeof id !== "string" || !whitelist.has(id)))
                    fail(`镜头「${beat.title}」缺 ${field} 明确分类或包含未登记 ID；不按名字猜测`);
            }
            if (beat.characterIds?.some(id => beat.offscreenCharacterIds?.includes(id))) fail(`镜头「${beat.title}」同一角色不能同时出镜与仅画外发声`);
        }
    }
}

/** Exact non-overlapping sourceQuote anchors must consume every text-bearing
 * character in order. Ignoring punctuation/whitespace *between* anchors is
 * allowed; repeated literal quotes consume distinct locations. */
export function validateSourceCoverage(span: SourceSpan, scenes: ChapterScenePlan[]): Array<{ beat: ChapterBeat; offset: number; quote: string }> {
    const entries: Array<{ beat: ChapterBeat; offset: number; quote: string }> = [];
    const source = span.text;
    let cursor = 0;
    for (const beat of scenes.flatMap(scene => scene.beats)) {
        const quote = String(beat.sourceQuote || "").trim();
        if (!semanticText(quote)) fail(`镜头「${beat.title}」缺逐字原文锚点（批次起点 ${span.start}）`);
        const at = source.indexOf(quote, cursor);
        if (at < 0) fail(`镜头「${beat.title}」原文锚点不在本批剩余范围或顺序错误：${quote.slice(0, 72)}`);
        const omitted = source.slice(cursor, at);
        if (!nonText.test(omitted)) fail(`原文位置 ${span.start + cursor} 未覆盖：${omitted.slice(0, 120)}`);
        entries.push({ beat, offset: span.start + at, quote });
        cursor = at + quote.length;
    }
    if (!nonText.test(source.slice(cursor))) fail(`原文位置 ${span.start + cursor} 未覆盖：${source.slice(cursor, cursor + 120)}`);
    return entries;
}

/** A literal known-name hit in a non-quote source span is only a review cue,
 * never an assertion that the person or object is visible. Match only unique
 * registered labels, and do not bind/merge or hard block based on a name. */
export function sourceMentionDiagnostics(span: SourceSpan, scenes: ChapterScenePlan[], batchIndex: number,
    refs: { characterRefs?: ChapterDemandRef[]; propRefs?: ChapterDemandRef[] }): SourceCoverageDiagnostic[] {
    const entries = validateSourceCoverage(span, scenes);
    const unique = (list: ChapterDemandRef[]) => list.filter(row => row.name.length >= 2
        && list.filter(other => other.name === row.name && other.id !== row.id).length === 0
        && !list.some(other => other.name !== row.name && other.name.includes(row.name)));
    const candidates = [
        ...unique(refs.characterRefs || []).map(row => ({ ...row, kind: "character" as const })),
        ...unique(refs.propRefs || []).map(row => ({ ...row, kind: "prop" as const })),
    ];
    return entries.flatMap(({ beat, offset, quote }) => {
        const visibleText = quote.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, "");
        return candidates.filter(row => visibleText.includes(row.name) && !(row.kind === "character"
            ? [...(beat.characterIds || []), ...(beat.offscreenCharacterIds || [])]
            : beat.propIds || []).includes(row.id))
            .map(row => ({ batchIndex, sourceOffset: offset, quote, kind: row.kind, id: row.id, name: row.name }));
    });
}

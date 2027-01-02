import { createHash } from "node:crypto";
import { projectWriterDialogue } from "@basketikun/canvas-agent/drama/segment-writer";
import type { ClipTranscript } from "../runtime/subtitle-transcribe.js";
import { sourceClipTiming } from "./clip-timing.js";

type Row = Record<string, any>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter(x => x && typeof x === "object") : [];
export type ClipDialoguePlanLine = { id: string; shotId: string; text: string; expectedStart: number | null; expectedEnd: number | null;
    shotStart: number; shotEnd: number; crossBoundary: boolean };
type Status = "matched" | "suspected_omission" | "suspected_truncation" | "timing_mismatch" | "inconclusive";
const note = "按当前正式镜头台词与所选成片的本地 ASR 转录核对。时间为 Clip 内秒数；同音字、繁简、口音、重叠语音和配乐会影响识别。不能据此确认说话人、口型、实际漏说或有无额外人声，请按时间回听。";

/** Use the same source-owned lines/shot windows as the writer. Never compare captions or generated prompt prose. */
export function clipAuditScript(source: Row, targetId: string): ClipDialoguePlanLine[] | undefined {
    const group = rows(source.segments).find(s => s.id === targetId);
    if (!Array.isArray(group?.shot_ids)) return;
    const timing = sourceClipTiming(source, { id: targetId, shotIds: group.shot_ids });
    if (!timing) return;
    const fps = (source.fps_num ?? 24) / (source.fps_den ?? 1);
    const shots = timing.shots.map(({ sourceShot, duration }) => ({ ...sourceShot, duration_frames: Math.round(duration * fps) }));
    const ids = new Set(timing.shots.map(s => s.id));
    const utterances = rows(source.utterances);
    const plans = projectWriterDialogue(source, shots, fps);
    const result: ClipDialoguePlanLine[] = [];
    // A sentence can span an entire intermediate Clip. Only actual Shot refs/anchors establish that link.
    const incoming = utterances.filter(u => u.text && u.start?.shotId && !ids.has(u.start.shotId))
        .map(u => ({ u, i: timing.shots.findIndex(s => s.id === u.end?.shotId || rows(s.sourceShot.utterance_refs).some(r => r.utteranceId === u.id)) }))
        .filter(x => x.i >= 0);
    for (const [i, plan] of plans.entries()) {
        const shotId = timing.shots[i].id;
        const originals = utterances.filter(u => (u.start?.shotId || u.shot_id) === shotId)
            .sort((a, b) => (a.start?.localFrame ?? Infinity) - (b.start?.localFrame ?? Infinity));
        for (const [j, line] of plan.dialogues.entries()) {
            const at = originals.findIndex(u => (u.text || u.dialogue) === line.text);
            const u = at < 0 ? undefined : originals.splice(at, 1)[0];
            if (!u && incoming.some(x => x.i === i && x.u.text === line.text)) continue; // legacy duplicate of the same tail
            result.push({ id: String(u?.id || shotId + ":" + (j + 1)), shotId, text: line.text,
                expectedStart: line.startSec ?? null, expectedEnd: line.endSec ?? null,
                shotStart: plan.startSec, shotEnd: plan.endSec, crossBoundary: !!u?.end?.shotId && !ids.has(u.end.shotId) });
        }
    }
    // A line that started in the previous Clip is neither an omission nor a silent current Clip.
    for (const { u, i } of incoming) {
        result.push({ id: String(u.id), shotId: timing.shots[i].id, text: String(u.text), expectedStart: null,
            expectedEnd: null, shotStart: plans[i].startSec, shotEnd: plans[i].endSec, crossBoundary: true });
    }
    return result;
}

/** Map authored local Shot windows onto the selected final's assembly clock.
 * Each Clip keeps its authored timing; only the offset changes. Never stretch dialogue
 * to pretend the actual video followed the plan. A shorter/longer Clip is review evidence. */
export function finalDialoguePlan(source: Row, manifest: readonly { targetId: string; duration: number }[]) {
    const groups = rows(source.segments);
    if (!groups.length || groups.length !== manifest.length) return;
    let planned = 0, actual = 0;
    const offsets = new Map<string, number>();
    const discrepancies: {targetId:string; planned:number; assembled:number}[] = [];
    const shotIds: string[] = [];
    const windows: {targetId:string; start:number; end:number; shotIds:string[]}[] = [];
    for (const [i, clip] of manifest.entries()) {
        const group = groups[i];
        if (group.id !== clip.targetId || !Array.isArray(group.shot_ids) || !Number.isFinite(clip.duration) || clip.duration <= 0) return;
        const timing = sourceClipTiming(source, {id:group.id, shotIds:group.shot_ids});
        if (!timing) return;
        for (const shot of timing.shots) {
            if (offsets.has(shot.id)) return;
            offsets.set(shot.id, actual - planned);
            shotIds.push(shot.id);
        }
        windows.push({targetId:clip.targetId,start:actual,end:actual+clip.duration,shotIds:[...group.shot_ids]});
        if (Math.abs(timing.duration - clip.duration) > 0.05)
            discrepancies.push({targetId:clip.targetId, planned:timing.duration, assembled:clip.duration});
        planned += timing.duration;
        actual += clip.duration;
    }
    const lines = clipAuditScript({...source, segments:[{id:"__final__",shot_ids:shotIds}]}, "__final__");
    if (!lines) return;
    const utterances = new Map(rows(source.utterances).map(u=>[String(u.id),u]));
    const shift = (time:number|null, offset:number) => time === null ? null : Math.round((time + offset)*1e6)/1e6;
    const plan = lines.map(line=>{
        const startOffset = offsets.get(line.shotId) ?? 0;
        const endShot = utterances.get(line.id)?.end?.shotId;
        const endOffset = offsets.get(endShot) ?? startOffset;
        return {...line, expectedStart:shift(line.expectedStart,startOffset), expectedEnd:shift(line.expectedEnd,endOffset),
            shotStart:shift(line.shotStart,startOffset)!, shotEnd:shift(line.shotEnd,startOffset)!};
    });
    const actions = windows.flatMap(window=>clipAuditActions(source,window.targetId).map(action=>({
        ...action,start:shift(action.start,window.start)!,end:shift(action.end,window.start)!,
    })));
    return {plan, discrepancies, duration:actual, windows, actions};
}

const tokens = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{M}\p{N}])+/gu) ?? [];
type Atom = { token: string; word: string; ordinal: number; start: number; end: number; observedEnd: number; confidence: number };
type DialogueReviewCue = { kind: "intra_line_gap"; start: number; end: number };
export type DialogueActionContext = { shotId: string; start: number; end: number; text: string };
/** Use only the authored visual/action track, not generated prompt or subtitles. */
export function clipAuditActions(source: Row, targetId: string): DialogueActionContext[] {
    const group = rows(source.segments).find(s => s.id === targetId);
    if (!Array.isArray(group?.shot_ids)) return [];
    const timing = sourceClipTiming(source, { id: targetId, shotIds: group.shot_ids });
    let cursor = 0;
    return (timing?.shots ?? []).flatMap(({id,sourceShot,duration}) => {
        const start = cursor;
        cursor += duration;
        const texts = [...new Set([sourceShot.action, sourceShot.visual, sourceShot.description]
            .filter((value): value is string => typeof value === "string" && Boolean(value.trim())))];
        return texts.map(text => ({shotId:id,start,end:cursor,text}));
    });
}
export type DialogueIssueKind = "missing_audio" | "omission" | "truncation" | "timing" | "gap" | "extra_speech" | "repeated_speech" | "action_readout" | "uncertain_speech";
export type DialogueListeningDecision = "confirmed" | "false_positive" | "uncertain";
export type DialogueIssue = {
    id: string; kind: DialogueIssueKind; certainty: "confirmed" | "suspected" | "insufficient";
    start: number | null; end: number | null; lineId?: string; text?: string; expectedText?: string; message: string;
    reviewed?: { decision: DialogueListeningDecision; reviewedAt: string; source: "human_listening_review" };
};
export type DialogueAssessment = {
    state: "not_checked" | "insufficient" | "asr_review" | "asr_matched" | "no_dialogue_detected" | "verified_no_audio";
    humanListening: boolean;
    listenedIssueCount: number;
    allIssuesReviewed: boolean;
    source: "none" | "asr" | "ffprobe";
};
export const DIALOGUE_AUDIT_RULE_VERSION = 2;
const issueHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0,32);
function makeDialogueIssue(value: Omit<DialogueIssue,"id"|"reviewed">): DialogueIssue {
    return { id: issueHash([DIALOGUE_AUDIT_RULE_VERSION,value]), ...value };
}

// A review threshold, not an acoustic silence detector. Only whole, reliable text matches reach here.
const REVIEW_GAP_SEC = 2;
function intraLineCues(slice: Atom[]): DialogueReviewCue[] {
    const cues: DialogueReviewCue[] = [];
    for (let i = 1; i < slice.length; i++) {
        const left = slice[i - 1], right = slice[i];
        // Multiple tokens from one ASR word share one span. Never bridge skipped/invalid words,
        // or report a gap covered by an earlier overlapping word elsewhere in the transcript.
        if (right.ordinal === left.ordinal + 1 && left.observedEnd === left.end
            && left.confidence >= 0.6 && right.confidence >= 0.6 && right.start - left.end >= REVIEW_GAP_SEC)
            cues.push({ kind: "intra_line_gap", start: left.end, end: right.start });
    }
    return cues;
}
const within = (x: number, lo: number, hi: number) => Math.max(0, lo - x, x - hi);
const reliable = (a: Atom[]) => a.length > 0 && a.every(x => x.confidence >= 0.35) && a.reduce((s, x) => s + x.confidence, 0) / a.length >= 0.6;

/** Confident unmatched words are listening cues, never proof of an extra spoken line. */
function unmatchedSpeechCues(axis: Atom[], claims: ReadonlySet<number>, repeatedShort: ReadonlySet<string>, minConfidence = 0.75, minWords = 2) {
    const claimedOrdinals = new Set([...claims].map(index => axis[index].ordinal));
    const cues: { start: number; end: number; text: string }[] = [];
    let run: Atom[] = [];
    const flush = () => {
        if (run.length) {
            const first = run[0], end = Math.max(...run.map(w => w.end));
            // Ignore weak single interjections / likely ASR fragments.
            const singleRepeat = run.length === 1 && first.confidence >= 0.9
                && repeatedShort.has(tokens(first.word).join(""))
                && ![...claims].some(i => first.start < axis[i].end && first.end > axis[i].start);
            // A high-confidence independent repetition of a matched one-word line
            // is worth listening to even when the entire spoken line is one character.
            if (end - first.start >= (singleRepeat ? 0.08 : 0.3) && (singleRepeat || run.length >= minWords
                || (first.confidence >= 0.85 && tokens(first.word).length >= 2))) {
                cues.push({ start: first.start, end, text: run.map(w => w.word).join(" ").trim() });
            }
        }
        run = [];
    };
    let previousOrdinal = -1;
    for (const word of axis) {
        if (word.ordinal === previousOrdinal) continue;
        previousOrdinal = word.ordinal;
        if (claimedOrdinals.has(word.ordinal) || word.confidence < minConfidence) {
            flush();
            continue;
        }
        const last = run.at(-1);
        if (last && (word.ordinal !== last.ordinal + 1 || word.start - last.end > 0.75)) flush();
        run.push(word);
    }
    flush();
    return cues;
}

export function compareClipDialogue(script: ClipDialoguePlanLine[], transcript?: ClipTranscript, options: {actions?: readonly DialogueActionContext[]} = {}) {
    const words = transcript?.words ?? [];
    const duration = transcript?.durationSeconds ?? 0;
    // All tokens from a Whisper word share its observed span. Never interpolate character timestamps.
    let observedEnd = 0;
    let invalidWord = false;
    const axis: Atom[] = words.flatMap((w, ordinal) => {
        if (!w || typeof w.word !== "string" || !Number.isFinite(w.start) || !Number.isFinite(w.end)
            || !(w.start >= 0 && w.end > w.start && w.end <= duration + 0.15)) {
            invalidWord = true; return [];
        }
        observedEnd = Math.max(observedEnd, w.end);
        return tokens(w.word).map(token => ({ token, ordinal, word: w.word, start: w.start, end: w.end, observedEnd, confidence: w.probability }));
    });
    const uncertain = invalidWord || !axis.length || !Number.isFinite(duration) || !(duration > 0)
        || !Number.isFinite(transcript?.noSpeechProbability) || (transcript?.noSpeechProbability ?? 1) < 0 || (transcript?.noSpeechProbability ?? 1) > 0.5
        || axis.some((a, i) => !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1 || i > 0 && a.start < axis[i - 1].start);
    const absentAudio = transcript?.audioTrack === "absent" && Number.isFinite(duration) && duration > 0;
    const claims = new Set<number>();
    const lines = script.map(l => ({ ...l,
        status: "inconclusive" as Status, heardStart: null as number | null, heardEnd: null as number | null, heardText: "", reviewCues: [] as DialogueReviewCue[], message: "" }));
    // Reserve complete occurrences first, nearest to their authored window. This stops an omitted
    // first occurrence or a partial sentence from stealing the one recording of a later repeated line.
    const matches = script.map((s, i) => {
        const needle = tokens(s.text), candidates: { first: number; n: number; complete: boolean; distance: number; i: number }[] = [];
        if (!s.crossBoundary && !uncertain) for (let k = 0; k < axis.length; k++) {
            let n = 0;
            while (n < needle.length && axis[k + n]?.token === needle[n]) n++;
            if (!n) continue;
            const complete = n === needle.length;
            if (!complete && (n < 2 || n < needle.length / 3)) continue;
            const distance = s.expectedStart === null ? within(axis[k].start, s.shotStart, s.shotEnd) : Math.abs(s.expectedStart - axis[k].start);
            candidates.push({ first: k, n, complete, distance, i });
        }
        return candidates;
    }).flat().sort((a, b) => Number(b.complete) - Number(a.complete) || b.n - a.n || a.distance - b.distance || a.i - b.i || a.first - b.first);
    const assigned = new Map<number, typeof matches[number]>();
    for (const m of matches) {
        if (assigned.has(m.i)) continue;
        const slice = axis.slice(m.first, m.first + m.n);
        if (slice.some((_, j) => claims.has(m.first + j))) continue;
        assigned.set(m.i, m);
        slice.forEach((_, j) => claims.add(m.first + j));
    }
    for (const [i, s] of script.entries()) {
        const l = lines[i], m = assigned.get(i);
        if (absentAudio) {
            if (!s.crossBoundary) { l.status = "suspected_omission"; l.message = "归档视频没有音频流，无法包含计划台词"; }
            else l.message = "归档视频没有音频流，但台词跨 Clip，需核对邻段";
            continue;
        }
        if (s.crossBoundary) { l.message = "台词跨 Clip，不能仅凭本段判定完整性"; continue; }
        if (uncertain || !tokens(s.text).length) { l.message = "无足够可靠的词级时间戳，需人工回听"; continue; }
        const from = s.expectedStart ?? s.shotStart, to = s.expectedEnd ?? s.shotEnd;
        if (!m) {
            const neighborhood = axis.filter(w => w.end >= from && w.start <= to);
            const expected = new Set(tokens(s.text));
            // Scattered text overlap is a possible substitution/ASR error, not evidence of silence.
            if (!reliable(neighborhood.length ? neighborhood : axis) || neighborhood.some(w => expected.has(w.token))) {
                l.message = "局部转录不确定或部分相似，未能核对整句"; continue;
            }
            l.status = "suspected_omission"; l.message = "可信转录中没有找到这一句，疑似漏说；请回听原声"; continue;
        }
        const slice = axis.slice(m.first, m.first + m.n);
        l.heardStart = slice[0].start; l.heardEnd = slice[slice.length - 1].end;
        l.heardText = [...new Map(slice.map(x => [x.ordinal, x.word])).values()].join(" ").trim();
        if (!reliable(slice)) { l.message = "字面相似，但这些词的识别置信度不足"; continue; }
        if (!m.complete) {
            if (m.first + m.n === axis.length && duration - l.heardEnd <= 0.5) {
                l.status = "suspected_truncation"; l.message = "只匹配到句首，识别在成片结尾中断；请回听末尾";
            } else l.message = "只匹配到句首，无法区分改词、漏词或识别误差";
            continue;
        }
        l.reviewCues = intraLineCues(slice);
        if ((s.expectedStart !== null && Math.abs(l.heardStart - from) > 0.5) || l.heardStart < from - 0.5 || l.heardEnd > to + 0.5) {
            l.status = "timing_mismatch"; l.message = "识别到整句，但开口或收尾与正式镜头时间窗不符"; continue;
        }
        l.status = "matched"; l.message = "转录匹配整句";
    }
    // An unmatched word could be part of an unresolved or cross-Clip line. Do not speculate
    // about cross-Clip speech. When a planned line is inconclusive (partial ASR match), its
    // own words must not be reported as extra, but clearly separate unexpected speech still
    // deserves a review cue: that is exactly where extra readings tend to hide.
    const noCrossBoundary = lines.every(l => !l.crossBoundary);
    const unresolved = lines.filter(l => !["matched", "timing_mismatch"].includes(l.status));
    const allMatched = unresolved.length === 0;
    // A partially recognised sentence may run outside its authored window. Reserve its
    // observed phrase plus adjacent, text-overlapping words; do not suppress an unrelated
    // utterance just because it contains a common Han character from that sentence.
    const ambiguousClaims = new Set(claims);
    for (const line of unresolved) {
        const expected = new Set(tokens(line.text));
        const from = Math.min(line.expectedStart ?? line.shotStart, line.heardStart ?? Infinity);
        const to = Math.max(line.expectedEnd ?? line.shotEnd, line.heardEnd ?? -Infinity);
        const overlapping = axis.map((word, index) => ({ word, index })).filter(({ word }) =>
            expected.has(word.token) && word.end >= from - 0.5 && word.start <= to + 0.75);
        for (const { index } of overlapping) ambiguousClaims.add(index);
    }
    const repeatedShort = new Set(lines.filter(line=>["matched","timing_mismatch"].includes(line.status))
        .map(line=>tokens(line.text)).filter(value=>value.length===1).map(value=>value[0]!));
    const unmatchedSpeech = !absentAudio && !uncertain && noCrossBoundary
        ? allMatched ? unmatchedSpeechCues(axis, claims, repeatedShort)
            : unmatchedSpeechCues(axis, ambiguousClaims, repeatedShort, 0.45, 2)
        : [];
    // A complete text match does not clear substantial residual, low-confidence speech.
    // Keep it review-only (inconclusive) without creating a paid repair evidence token.
    // Words sharing one ASR time span with a matched token stay ambiguous.
    const claimedOrdinals = new Set([...claims].map(index => axis[index].ordinal));
    // A word that includes both matched and residual characters must be reviewed
    // as a whole word. Character timestamps cannot be invented to isolate a syllable.
    const overlappingResidual = [...new Map(axis.flatMap((word,index) =>
        !claims.has(index) && claimedOrdinals.has(word.ordinal) && word.confidence >= 0.35
            ? [[word.ordinal,word] as const] : [])).values()];
    const substantialResidual=(word:Atom)=>word.end-word.start>=0.3&&word.confidence>=0.35
        || word.end-word.start>=0.08&&word.confidence>=0.85;
    const unclaimedSpeech = axis.some(word => !claimedOrdinals.has(word.ordinal) && substantialResidual(word));
    const uncertainResidual = !absentAudio && allMatched && (overlappingResidual.length > 0 || !unmatchedSpeech.length && unclaimedSpeech);
    // A silent plan is never evidence of a silent output. A confident unexpected utterance
    // is a review cue, not a proof of a generated extra line. Only a valid recognition
    // result with no word/text evidence, or a confirmed absent audio stream, can clear it.
    const validNoSpeech = Boolean(transcript && Number.isFinite(duration) && duration > 0
        && (absentAudio || (words.length === 0 && !transcript.text?.trim()
            && Number.isFinite(transcript.noSpeechProbability) && transcript.noSpeechProbability >= 0 && transcript.noSpeechProbability <= 1)));
    const silenceNote = !lines.length
        ? absentAudio ? "本段无计划台词，且归档视频经探测没有音频流。"
            : unmatchedSpeech.length ? "本段没有计划台词，但转录发现未安排的人声候选，请按时间回听。"
            : validNoSpeech ? "本段没有计划台词，ASR 未识别到人声；不等同于确认原声完全静音。"
            : "本段没有计划台词，但缺少足够的原声识别证据，需回听核对。"
        : "";
    const status = unmatchedSpeech.length || lines.some(l => l.reviewCues.length || !["matched", "inconclusive"].includes(l.status)) ? "review"
        : !lines.length ? validNoSpeech ? "no_dialogue" : "inconclusive"
        : lines.some(l => l.status === "inconclusive") || uncertainResidual ? "inconclusive" : "matched";
    const residualNote = uncertainResidual && lines.length ? "另有置信度不足的未对齐转录内容，请回听原声。" : "";
    const assessment:DialogueAssessment = {
        state: absentAudio ? "verified_no_audio" : !transcript ? "not_checked" : status === "review" ? "asr_review"
            : status === "matched" ? "asr_matched" : status === "no_dialogue" ? "no_dialogue_detected" : "insufficient",
        source: absentAudio ? "ffprobe" : transcript ? "asr" : "none",
        humanListening:false,listenedIssueCount:0,allIssuesReviewed:false,
    };
    const issues:DialogueIssue[]=[];
    const event = (value:Omit<DialogueIssue,"id"|"reviewed">) => issues.push(makeDialogueIssue(value));
    const range = (start:number|null,end:number|null):[number|null,number|null] => {
        if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(duration) || duration <= 0) return [null,null];
        const a=Math.max(0,start), b=Math.min(duration,end);
        return b>a && a<duration ? [a,b] : [null,null];
    };
    const timed = (kind:DialogueIssueKind,certainty:DialogueIssue["certainty"],s:number|null,e:number|null,message:string,extra:Partial<Pick<DialogueIssue,"lineId"|"text"|"expectedText">>={})=>{
        const [start,end]=range(s,e);event({kind,certainty,start,end,message,...extra});
    };
    if(absentAudio && lines.length) timed("missing_audio","confirmed",0,duration,
        "FFprobe 确认视频没有音轨；计划对白需核对，跨段台词仍需邻段证据。");
    for (const line of lines) {
        const expectedFrom=line.expectedStart??line.shotStart, expectedTo=line.expectedEnd??line.shotEnd;
        const common={lineId:line.id,expectedText:line.text,...(line.heardText?{text:line.heardText}:{})};
        if (line.status==="suspected_omission" && !absentAudio)
            timed("omission","suspected",expectedFrom,expectedTo,line.message,common);
        if (line.status==="suspected_truncation")
            timed("truncation","suspected",line.heardStart,duration,line.message,common);
        if (line.status==="timing_mismatch")
            timed("timing","suspected",line.heardStart,line.heardEnd,line.message,common);
        if (line.status==="inconclusive")
            timed("uncertain_speech","insufficient",line.heardStart??expectedFrom,line.heardEnd??expectedTo,line.message,common);
        for(const cue of line.reviewCues)
            timed("gap","suspected",cue.start,cue.end,"ASR 匹配到整句，但相邻词间隔较长；需回听，不等同于声学断句。",common);
    }
    const normalized = (text:string)=>tokens(text).join("\u0000");
    const plannedTokens=new Set(script.map(line=>normalized(line.text)));
    for(const cue of unmatchedSpeech) {
        const heard=normalized(cue.text);
        const repeated=heard && plannedTokens.has(heard) && lines.find(line=>["matched","timing_mismatch"].includes(line.status) && normalized(line.text)===heard);
        // Compare token boundaries and exact authored terms only, not fuzzy
        // homophones. The result is a candidate for listening, never attribution.
        const clause = repeated ? undefined : (options.actions??[]).filter(action=>cue.end>=action.start-0.5 && cue.start<=action.end+0.5)
            .flatMap(action=>action.text.split(/[，。；！？、：\n,.!?;:]+/u).filter(Boolean))
            .find(text => {
                const candidate=normalized(text);
                if(!heard || plannedTokens.has(heard))return false;
                if(candidate===heard)return tokens(cue.text).length>=2;
                return tokens(cue.text).length>=4 && ("\u0000"+candidate+"\u0000").includes("\u0000"+heard+"\u0000");
            });
        timed(repeated?"repeated_speech":clause?"action_readout":"extra_speech","suspected",cue.start,cue.end,
            repeated?"疑似计划台词被额外朗读；重复候选需回听确认。":clause?"未对齐的识别内容与正式动作/画面描述字面重合；需回听确认是否误读。":"存在未对齐的语音候选，请回听，不等同于确认额外朗读。",
            {text:cue.text,...(repeated?{expectedText:repeated.text,lineId:repeated.id}:clause?{expectedText:clause.slice(0,300)}:{})});
    }
    if (!uncertain && !absentAudio && noCrossBoundary) for (const word of overlappingResidual)
        timed("uncertain_speech","insufficient",word.start,word.end,"同一 ASR 词同时包含已匹配与未匹配字符，无法定位独立语音；请回听整词。",{text:word.word});
    if (!uncertain && uncertainResidual && !overlappingResidual.length) {
        const residual = [...new Map(axis.filter(word=>!claimedOrdinals.has(word.ordinal)&&substantialResidual(word)).map(word=>[word.ordinal,word])).values()];
        for(const word of residual)timed("uncertain_speech","insufficient",word.start,word.end,"低置信未对齐内容，不能据此确认漏读或多读。",{text:word.word});
    }
    if(!lines.length && status==="inconclusive" && !issues.length)
        timed("uncertain_speech","insufficient",0,duration,"缺少可信的转录证据，请回听原声。");
    return { status, lines, note: silenceNote + residualNote + note, unmatchedSpeech, assessment, issues };
}

export function restrictDialogueAssessment(report: ReturnType<typeof compareClipDialogue>) {
    // Source/assembly mismatch is review scope, not a new ASR problem. Preserve
    // the measured cues while avoiding a quality pass on the wrong authored clock.
    if (report.status === "matched" || report.status === "no_dialogue") report.status = "review";
    if (report.assessment.state !== "verified_no_audio" && report.assessment.state !== "not_checked") report.assessment.state = "insufficient";
    return report;
}

/** Localise only explicit ASR issues or measured assembly discrepancies to the
 * final manifest. Use actual assembly windows for heard times and exact formal
 * shot ownership for expected lines; an issue spanning two clips implicates both. */
export function finalDialogueRepairTargets(timing: NonNullable<ReturnType<typeof finalDialoguePlan>>, report: ReturnType<typeof compareClipDialogue>): string[] {
    const ids = new Set(timing.discrepancies.map(item=>item.targetId));
    const range = (start: number | null, end: number | null) => {
        if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
        for (const window of timing.windows) if (window.start < end && window.end > start) ids.add(window.targetId);
    };
    for (const line of report.lines) {
        if (line.status === "matched" && !line.reviewCues.length) continue;
        const owner = timing.windows.find(window => window.shotIds.includes(line.shotId));
        if (owner) ids.add(owner.targetId);
        range(line.expectedStart ?? line.shotStart, line.expectedEnd ?? line.shotEnd);
        range(line.heardStart, line.heardEnd);
        for (const cue of line.reviewCues) range(cue.start,cue.end);
    }
    for (const issue of report.issues) range(issue.start,issue.end);
    return timing.windows.filter(window=>ids.has(window.targetId)).map(window=>window.targetId);
}

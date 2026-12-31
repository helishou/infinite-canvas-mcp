import { authorDurationSeconds } from "./author-timing.js";
import { DialogueStandard, dialogueRules, SpokenMs } from "./pacing.js";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(row => row && typeof row === "object") : [];
const frame = (n: unknown): number | undefined => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

export type WriterDialogue = {
    text: string;
    speaker?: string;
    delivery?: string;
    voiceover?: boolean;
    /** Authored anchors are in different Shot-local coordinate systems; seconds below are Clip-relative. */
    startSec?: number;
    endSec?: number;
};
export type WriterDialogueShot = { startSec: number; endSec: number; dialogues: WriterDialogue[]; continuesDialogue: boolean };

/** One projection for the Studio writer and the automatic writer; never writes timing back to the screenplay. */
export function projectWriterDialogue(source: Row, shots: Row[], fps: number, utterances: unknown = source.utterances): WriterDialogueShot[] {
    const rate = Number.isFinite(fps) && fps > 0 ? fps : 24;
    // Maintain a common frame-coordinate accumulator for exact authored frame
    // anchors (including rational FPS). Millisecond durations are explicitly
    // converted into equivalent frame coordinates, never interpreted as frames.
    let cursor = 0;
    const spans = shots.map(shot => {
        const formal=frame(shot.duration_frames);
        const frames=source.durationAuthority!=="seconds"&&formal!==undefined&&formal>0?formal:authorDurationSeconds(shot,source,rate)*rate;
        const start=cursor;cursor+=frames;
        return {start,frames};
    });
    const output: WriterDialogueShot[] = spans.map(({ start, frames }) => ({
        startSec: start/rate, endSec: (start+frames)/rate, dialogues: [], continuesDialogue: false,
    }));
    const index = new Map(shots.map((s, i) => [String(s.id), i]));
    const subjects = new Map(rows(source.subject_registry).map(s => [s.id, s]));
    const characters = new Map(rows(source.character_registry).flatMap(c => [c.id, c.entity_id].filter(Boolean).map(id => [id, c] as const)));
    const toSeconds = (i: number, local: unknown) => {
        const n = frame(local);
        return n === undefined || n > spans[i].frames + 1e-9 ? undefined : (spans[i].start+n)/rate;
    };
    const line = (u: Row): WriterDialogue => {
        const subject = subjects.get(u.speakerSubjectId);
        return {
            text: String(u.text || u.dialogue || ""),
            speaker: String(u.speaker || u.speakerName || u.speaker_name || characters.get(subject?.entityRef?.id)?.name || subject?.name || u.speakerSubjectId || ""),
            ...(u.delivery ? { delivery: String(u.delivery) } : {}),
            ...(u.voiceover === true ? { voiceover: true } : {}),
        };
    };
    for (const u of rows(utterances)) {
        const from = index.get(String(u.start?.shotId || u.shot_id || ""));
        if (from === undefined) continue;
        const d = line(u);
        if (!d.text.trim()) continue;
        const to = u.end?.shotId ? index.get(String(u.end.shotId)) : from;
        const startSec = toSeconds(from, u.start?.localFrame);
        const endSec = to !== undefined && to >= from ? toSeconds(to, u.end?.localFrame) : undefined;
        if (startSec !== undefined) d.startSec = startSec;
        if (endSec !== undefined && endSec > (startSec ?? output[from].startSec)) d.endSec = endSec;
        output[from].dialogues.push(d);
        // A cross-cut sentence is one utterance. Its tail is neither new dialogue nor a silent shot.
        if (to !== undefined && to > from) for (let i = from + 1; i <= to; i++) output[i].continuesDialogue = true;
    }
    shots.forEach((shot, i) => {
        const plan = output[i];
        if (!plan.dialogues.length && !plan.continuesDialogue) {
            // Legacy/partly migrated drafts can still have dialogue only on this particular Shot.
            plan.dialogues = rows(shot.dialogues).map(line).filter(d => d.text.trim());
        }
        plan.dialogues.sort((a, b) => (a.startSec ?? Infinity) - (b.startSec ?? Infinity));
    });
    return output;
}

/** Scheduling estimates only. Source anchors never move and an estimate never blocks submission. */
type DialogueWindow = Pick<WriterDialogueShot, "startSec" | "endSec">;
function speechPlan(lines: WriterDialogue[], shot: DialogueWindow) {
    const base = dialogueRules[DialogueStandard];
    let cursor = shot.startSec;
    return lines.map((d, i) => {
        // Only explicit slow/breath-broken delivery cues bias the estimate. Emotion alone does not set a speed.
        const slow = /慢慢|缓慢|一字一顿|气喘吁吁|上气不接下气|\b(slowly|haltingly|breathless)\b/i.test(d.delivery || "");
        const rule = slow ? { ...base, charsPerSecond: base.charsPerSecond * 0.75 } : base;
        const needed = SpokenMs(d.text, rule) / 1000; // includes the release pause
        const from = d.startSec ?? cursor;
        // An explicit cross-cut endpoint can exceed this Shot; do not shorten it to the cut.
        const nextOnset = lines.slice(i + 1).find(other => other.startSec !== undefined)?.startSec;
        const until = d.endSec ?? nextOnset ?? shot.endSec;
        cursor = d.endSec ?? from + needed;
        return { d, needed, reserve: rule.pauseMs / 1000, from, until, tight: needed > until - from + 0.001 };
    });
}

export function writerDialogueWarnings(shots: ReadonlyArray<DialogueWindow & { dialogues?: WriterDialogue[] }>): string[] {
    return shots.flatMap((shot, i) => speechPlan(shot.dialogues || [], shot).flatMap((p, j) => !p.tight ? [] : [
        `镜头 ${i + 1} 第 ${j + 1} 句（${p.d.speaker || "未署名"}）：估算需 ${p.needed.toFixed(2)} 秒（含收尾），可排约 ${Math.max(0, p.until - p.from).toFixed(2)} 秒；建议延长镜头或移动整句，保留原文和自然语速。`,
    ]));
}

export function writerDialogueCues(lines: WriterDialogue[], shot: DialogueWindow): string[] {
    return speechPlan(lines, shot).map(({ d, needed, reserve, from, tight }) => {
        const cue = [
            d.startSec === undefined ? `onset unmarked (plan from ~${from.toFixed(3)}s)` : `onset ${d.startSec.toFixed(3)}s`,
            d.endSec === undefined ? "end unmarked" : `end ${d.endSec.toFixed(3)}s`,
            `plan ~${needed.toFixed(2)}s including ${reserve.toFixed(2)}s release`,
        ];
        if (tight) cue.push("tight speech window; shorten lead-in and action pauses, never truncate or accelerate the line");
        if (d.voiceover) cue.push("voice-over; no visible lip-sync required");
        if (d.delivery) cue.push(`delivery: ${d.delivery}`);
        return `Speech cue (Clip clock; directions only): ${cue.join("; ")}`;
    });
}

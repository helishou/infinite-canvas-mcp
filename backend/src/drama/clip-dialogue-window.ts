import { productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import type { DialogueWarningDetails } from "@basketikun/canvas-agent/generation-contract";
import { sourceClipTiming } from "./clip-timing.js";

type Row = Record<string, unknown>;
export type WindowWarning = { code: "DIALOGUE_WINDOW_TIGHT" | "DIALOGUE_CLIP_TAIL_TIGHT" | "DIALOGUE_CROSSES_CLIP" | "DIALOGUE_REPEATED"; message: string; dialogue?: DialogueWarningDetails };
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
const seconds = (value: number) => (value / 1000).toFixed(2);

type Numbering = ReturnType<typeof productionNumbering>;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const positive = (value: number | null | undefined) => typeof value === "number" && value > 0 ? value : undefined;

function speakerName(source: Row, line: Row) {
    const speakerId = text(line.speakerSubjectId);
    const subject = speakerId ? rows(source.subject_registry).find(row => row.id === speakerId) : undefined;
    const entityId = text(record(subject?.entityRef).id);
    const characters = rows(source.character_registry);
    const character = characters.find(row => row.id === entityId) || characters.find(row => row.id === speakerId);
    return text(character?.name) || text(character?.display_name) || text(subject?.display_name) || text(subject?.name)
        || text(line.speakerName) || "说话人未登记";
}

function dialogueDetails(source: Row, line: Row, numbering: Numbering, shotIds: string[], targetId: string): DialogueWarningDetails {
    const clip = numbering.clips.find(row => row.segmentId === targetId);
    const start = record(line.start), end = record(line.end);
    const startId = text(start.shotId), endId = text(end.shotId);
    const startOrdinal = shotIds.indexOf(startId), endOrdinal = shotIds.indexOf(endId);
    const first = numbering.shots.findIndex(row => row.shotId === startId), last = numbering.shots.findIndex(row => row.shotId === endId);
    const ids = startOrdinal >= 0 && endOrdinal >= startOrdinal
        ? shotIds.slice(startOrdinal, endOrdinal + 1)
        : first >= 0 && last >= first ? numbering.shots.slice(first, last + 1).map(row => row.shotId)
        : [...new Set([startId, endId].filter(Boolean))];
    return {
        ...(text(line.id) ? { utteranceId: text(line.id) } : {}),
        ...(text(line.speakerSubjectId) ? { speakerSubjectId: text(line.speakerSubjectId) } : {}),
        speakerName: speakerName(source, line), text: String(line.text), voiceover: line.voiceover === true,
        ...(text(line.delivery) ? { delivery: text(line.delivery) } : {}),
        ...(clip ? { clipNumber: clip.clipNumber } : {}),
        shots: ids.map(shotId => ({ shotId,
            shotNumber: positive(numbering.shots.find(row => row.shotId === shotId)?.shotNumber),
            shotInClip: positive(clip?.shots.find(row => row.shotId === shotId)?.shotInClip),
        })),
        ...(typeof start.localFrame === "number" ? { startLocalFrame: start.localFrame } : {}),
        ...(typeof end.localFrame === "number" ? { endLocalFrame: end.localFrame } : {}),
    };
}

function dialogueLabel(dialogue: DialogueWarningDetails) {
    const global = dialogue.shots.map(row => row.shotNumber);
    const local = dialogue.shots.map(row => row.shotInClip);
    const range = (numbers: Array<number | undefined>) => numbers.length && numbers.every(Boolean)
        ? numbers.length > 1 ? `第${numbers[0]}–${numbers.at(-1)}镜` : `第${numbers[0]}镜` : "";
    const globalLabel = range(global), localLabel = range(local);
    const shotsLabel = globalLabel ? globalLabel + (localLabel && localLabel !== globalLabel ? `（本段${localLabel}）` : "")
        : localLabel ? `本段${localLabel}` : "镜号未登记";
    return `${shotsLabel} · ${dialogue.speakerName}${dialogue.voiceover ? "（画外音/OS）" : ""}`;
}

/** A pacing estimate, never a transcript check or reason to discard a manual edit. */
export function clipDialogueWarnings(source: Row | undefined, targetId: string): WindowWarning[] {
    if (!source) return [];
    const clip = rows(source.segments).find(row => row.id === targetId);
    if (!Array.isArray(clip?.shot_ids)) return [];
    const timing = sourceClipTiming(source, { id: targetId, shotIds: clip.shot_ids.map(String) });
    if (!timing) return [];
    const frameMs = 1000 * Number(source.fps_den ?? 1) / Number(source.fps_num ?? 24);
    let cursor = 0;
    const slots = new Map(timing.shots.map(shot => {
        const begin = cursor;
        const frames = Math.round(shot.duration * 1000 / frameMs);
        cursor += frames;
        return [shot.id, { begin, frames }] as const;
    }));
    const numbering = productionNumbering(source);
    const shotIds = timing.shots.map(shot => shot.id);
    const warning: WindowWarning[] = [];
    const seenIds = new Set<string>();
    let latest: { dialogue: DialogueWarningDetails; end: number } | undefined;
    // Shot.dialogues is the current dialogue truth (per-shot lines, authored timing lives in
    // the prompt). source.utterances is only the legacy fallback for old drafts: once a shot
    // carries dialogues, its legacy utterance text/windows are leftovers and must not drive
    // pacing warnings (they used to flag lines the script had already shortened or moved).
    const shotById = new Map(rows(source.shots).map(shot => [String(shot.id), shot]));
    const legacySuperseded = (shotId: unknown) => Array.isArray(shotById.get(String(shotId ?? ""))?.dialogues);
    for (const line of rows(source.utterances)) {
        if (typeof line.text !== "string" || !line.text.trim()) continue;
        // A repeated reference to the same utterance ID is not a second line.
        const lineId = text(line.id);
        if (lineId && seenIds.has(lineId)) continue;
        if (lineId) seenIds.add(lineId);
        const start = record(line.start), end = record(line.end);
        const a = slots.get(String(start.shotId ?? "")), b = slots.get(String(end.shotId ?? ""));
        const dialogue = dialogueDetails(source, line, numbering, shotIds, targetId);
        if (!a || !b) {
            if ((a || b) && !legacySuperseded(start.shotId) && !legacySuperseded(end.shotId)) warning.push({ code: "DIALOGUE_CROSSES_CLIP", dialogue, message: `${dialogueLabel(dialogue)}：对白「${dialogue.text}」跨越 Clip 边界；请保留整句或先调整正式镜头分组` });
            continue;
        }
        if (legacySuperseded(start.shotId) || legacySuperseded(end.shotId)) continue;
        const from = start.localFrame, to = end.localFrame;
        if (typeof from !== "number" || typeof to !== "number" || !Number.isInteger(from) || !Number.isInteger(to) ||
            from < 0 || from >= a.frames || to < 0 || to > b.frames || b.begin + to <= a.begin + from) continue;
        const endFrame = b.begin + to;
        if (!latest || latest.end < endFrame) latest = { dialogue, end: endFrame };
        const delivery = String(line.delivery || "");
        const relaxed = /缓慢|低语|轻声|迟疑|哽咽|停顿|slow|whisper|hesitat/i.test(delivery);
        const han = (line.text.match(/\p{Script=Han}/gu) || []).length;
        const words = (line.text.match(/[\p{Script=Latin}\p{N}]+(?:['’][\p{Script=Latin}]+)*/gu) || []).length;
        if (!han && !words) continue;
        const pauses = Math.min(650, (line.text.match(/[，、。！？；,;!?…]+/gu) || []).length * 120);
        const need = (han / (relaxed ? 3.2 : 4.5) + words / (relaxed ? 2.0 : 2.7)) * 1000 + pauses;
        const window = (endFrame - a.begin - from) * frameMs;
        if (need > window + frameMs) warning.push({ code: "DIALOGUE_WINDOW_TIGHT",
            dialogue: { ...dialogue, availableSeconds: window / 1000, estimatedSeconds: need / 1000 },
            message: `${dialogueLabel(dialogue)}：对白时窗只有 ${seconds(window)} 秒，估算需 ${seconds(need)} 秒（少 ${seconds(need - window)} 秒）。原台词：「${dialogue.text}」；请提前开口或调整正式时长` });
    }
    if (latest && (cursor - latest.end) * frameMs + frameMs < 500) warning.push({ code: "DIALOGUE_CLIP_TAIL_TIGHT",
        dialogue: { ...latest.dialogue, tailSeconds: (cursor - latest.end) * frameMs / 1000 },
        message: `${dialogueLabel(latest.dialogue)}：末句说完到 Clip 结尾只剩 ${seconds((cursor - latest.end) * frameMs)} 秒。原台词：「${latest.dialogue.text}」；建议在原镜内留至少 0.50 秒收尾，不另加镜头` });
    return warning;
}

const normalizeLine = (text: string) => String(text || "").trim().replace(/\s+/g, "");

/** 仅用于调度撰写的有逐镜台词的正文。说明里的引语不算 H3 发声，拆成多条仍按顺序核对。 */
export function verifyWrittenSpeech(prompt: string, orderedShots: Row[]) {
    const lines = orderedShots.flatMap(shot => rows(shot.dialogues).map(line => text(line.text))).filter(Boolean);
    if (!lines.length) return prompt;
    const start = /^(?:detailed_description|integrated_multimodal_description):/im.exec(prompt);
    const offset = start ? start.index + start[0].length : prompt.length;
    const body = prompt.slice(offset).split(/^(?:overall_soundscape|non_diegetic_music):/im)[0];
    const tags = /(<d>\s*(?:\[[^\]\r\n]+\]\s*)?)([\s\S]*?)<\/d>/gi;
    const spoken = Array.from(body.matchAll(tags), match => match[2]);
    if (normalizeLine(lines.join("")) === normalizeLine(spoken.join(""))) return prompt;
    // 相同字词仅标点全半角不同，按逐句一一对应恢复原文，不为一个逗号重新请求模型。
    const comparable = (value: string) => normalizeLine(value).replace(/[，！？：；]/g, ch => ch.normalize("NFKC"));
    if (spoken.length !== lines.length || lines.some((line, i) => comparable(line) !== comparable(spoken[i]))) {
        throw new Error("CLIP_DIALOGUE_MISMATCH: H3 正文 <d> 台词与分镜逐字对白不一致，请按原顺序保留全部台词");
    }
    let index = 0;
    const exact = body.replace(tags, (_, prefix) => prefix + lines[index++] + "</d>");
    return prompt.slice(0, offset) + exact + prompt.slice(offset + body.length);
}

/** 提交前零成本静态检查：同一句台词在可见正文中出现的次数不得超过正式剧本预期次数。 */
export function dialogueRepeatWarnings(prompt: string, source: Row | undefined, targetId: string): WindowWarning[] {
    if (!source) return [];
    const clip = rows(source.segments).find(row => row.id === targetId);
    if (!Array.isArray(clip?.shot_ids)) return [];
    const shotIds = clip.shot_ids.map(String);
    const shotById = new Map(rows(source.shots).map(shot => [String(shot.id), shot]));
    const expected = new Map<string, number>();
    const expect = (text: unknown) => {
        const normalized = typeof text === "string" ? normalizeLine(text) : "";
        if (normalized) expected.set(normalized, (expected.get(normalized) || 0) + 1);
    };
    for (const shotId of shotIds) {
        const shot = shotById.get(shotId);
        if (Array.isArray(shot?.dialogues)) {
            for (const line of rows(shot!.dialogues)) expect(line.text);
            continue;
        }
        // Legacy drafts without Shot.dialogues still derive expectations from utterances.
        for (const line of rows(source.utterances)) {
            if (String(record(line.start).shotId ?? "") === shotId) expect(line.text);
        }
    }
    const actual = new Map<string, number>();
    for (const match of String(prompt || "").matchAll(/<d>\[[^\]]*\]([\s\S]*?)<\/d>/gu)) {
        const text = normalizeLine(match[1]);
        if (text) actual.set(text, (actual.get(text) || 0) + 1);
    }
    const warnings: WindowWarning[] = [];
    for (const [text, count] of actual) {
        const limit = expected.get(text) || 0;
        if (count > limit) warnings.push({ code: "DIALOGUE_REPEATED",
            message: `台词「${text.slice(0, 32)}${text.length > 32 ? "…" : ""}」在正文中出现 ${count} 次，正式剧本预期 ${limit} 次；请删除多写的对白后再生成` });
    }
    return warnings;
}

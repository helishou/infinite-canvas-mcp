import { sourceClipTiming } from "./clip-timing.js";

type Row = Record<string, unknown>;
type WindowWarning = { code: "DIALOGUE_WINDOW_TIGHT" | "DIALOGUE_CLIP_TAIL_TIGHT" | "DIALOGUE_CROSSES_CLIP" | "DIALOGUE_REPEATED"; message: string };
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
const seconds = (value: number) => (value / 1000).toFixed(2);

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
    const warning: WindowWarning[] = [];
    let latest: { id: string; end: number } | undefined;
    for (const line of rows(source.utterances)) {
        if (typeof line.text !== "string" || !line.text.trim()) continue;
        const start = record(line.start), end = record(line.end);
        const a = slots.get(String(start.shotId ?? "")), b = slots.get(String(end.shotId ?? ""));
        const id = String(line.id || "未编号对白");
        if (!a || !b) {
            if (a || b) warning.push({ code: "DIALOGUE_CROSSES_CLIP", message: `对白 ${id} 跨越 Clip 边界；请保留整句或先调整正式镜头分组` });
            continue;
        }
        const from = start.localFrame, to = end.localFrame;
        if (typeof from !== "number" || typeof to !== "number" || !Number.isInteger(from) || !Number.isInteger(to) ||
            from < 0 || from >= a.frames || to < 0 || to > b.frames || b.begin + to <= a.begin + from) continue;
        const endFrame = b.begin + to;
        if (!latest || latest.end < endFrame) latest = { id, end: endFrame };
        const delivery = String(line.delivery || "");
        const relaxed = /缓慢|低语|轻声|迟疑|哽咽|停顿|slow|whisper|hesitat/i.test(delivery);
        const han = (line.text.match(/\p{Script=Han}/gu) || []).length;
        const words = (line.text.match(/[\p{Script=Latin}\p{N}]+(?:['’][\p{Script=Latin}]+)*/gu) || []).length;
        if (!han && !words) continue;
        const pauses = Math.min(650, (line.text.match(/[，、。！？；,;!?…]+/gu) || []).length * 120);
        const need = (han / (relaxed ? 3.2 : 4.5) + words / (relaxed ? 2.0 : 2.7)) * 1000 + pauses;
        const window = (endFrame - a.begin - from) * frameMs;
        if (need > window + frameMs) warning.push({ code: "DIALOGUE_WINDOW_TIGHT",
            message: `对白 ${id} 在正式镜头中只有 ${seconds(window)} 秒，按台词长度和表演方式估算需 ${seconds(need)} 秒；请提前开口或调整正式时长` });
    }
    if (latest && (cursor - latest.end) * frameMs + frameMs < 500) warning.push({ code: "DIALOGUE_CLIP_TAIL_TIGHT",
        message: `末句 ${latest.id} 说完到 Clip 结尾只剩 ${seconds((cursor - latest.end) * frameMs)} 秒；建议在原镜内留至少 0.50 秒收尾，不另加镜头` });
    return warning;
}

const normalizeLine = (text: string) => String(text || "").trim().replace(/\s+/g, "");

/** 提交前零成本静态检查：同一句台词在可见正文中出现的次数不得超过正式剧本预期次数。 */
export function dialogueRepeatWarnings(prompt: string, source: Row | undefined, targetId: string): WindowWarning[] {
    if (!source) return [];
    const clip = rows(source.segments).find(row => row.id === targetId);
    if (!Array.isArray(clip?.shot_ids)) return [];
    const shotIds = new Set(clip.shot_ids.map(String));
    const expected = new Map<string, number>();
    for (const line of rows(source.utterances)) {
        const shotId = String(record(line.start).shotId ?? "");
        const text = typeof line.text === "string" ? normalizeLine(line.text) : "";
        if (!text || !shotIds.has(shotId)) continue;
        expected.set(text, (expected.get(text) || 0) + 1);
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

import { sourceClipTiming } from "./clip-timing.js";

type Row = Record<string, any>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRow) : [];
const contentFields = ["title", "visual", "camera", "action", "movement", "performance", "audio", "sound"] as const;
type Group = { id: string; shotIds: readonly string[] };
type Shot = { id: string; frames: number; content?: Row };

export type ArchivedClipShots = {
    version: 1 | 2;
    targetId: string;
    fpsNum: number;
    fpsDen: number;
    shots: Shot[];
    // v2 stores the complete formal Shot in content and its referenced utterances here, including an explicit empty list.
    utterances?: Row[];
};

const refs = (shot: Row) => rows(shot.utterance_refs).map(ref => ref.utteranceId);
const framesOf = (shot: Row) => Number(shot.duration_frames ?? (Number(shot.end_frame) - Number(shot.start_frame)));

export function archivedClipShotsAreComplete(value: unknown): boolean {
    if (!isRow(value) || value.version !== 2 || typeof value.targetId !== "string" || !value.targetId
        || !Number.isSafeInteger(value.fpsNum) || value.fpsNum <= 0 || !Number.isSafeInteger(value.fpsDen) || value.fpsDen <= 0
        || !Array.isArray(value.shots) || !value.shots.length || !Array.isArray(value.utterances)) return false;
    const shotIds = new Set<string>(), referenced = new Set<string>();
    for (const shot of value.shots) {
        if (!isRow(shot) || typeof shot.id !== "string" || !shot.id || shotIds.has(shot.id)
            || !Number.isSafeInteger(shot.frames) || shot.frames <= 0 || !isRow(shot.content)
            || shot.content.id !== shot.id || framesOf(shot.content) !== shot.frames) return false;
        shotIds.add(shot.id);
        const items = shot.content.utterance_refs;
        if (items !== undefined && (!Array.isArray(items) || items.some(ref => !isRow(ref)
            || typeof ref.utteranceId !== "string" || !ref.utteranceId))) return false;
        for (const id of refs(shot.content)) referenced.add(id);
    }
    // In particular a v2-shaped object missing a referenced dialogue is NOT proof of a complete snapshot.
    for (const line of value.utterances) {
        if (!isRow(line) || !referenced.delete(line.id) || typeof line.text !== "string"
            || !shotIds.has(line.start?.shotId) || !shotIds.has(line.end?.shotId)) return false;
    }
    return !referenced.size;
}

export function archiveClipShots(source: Row, group: Group): ArchivedClipShots | undefined {
    if (!rows(source.segments).some(row => row.id === group.id && Array.isArray(row.shot_ids))) return undefined;
    const timing = sourceClipTiming(source, group);
    if (!timing) return undefined;
    const shots = timing.shots.map(({ id, sourceShot }) => ({ id, frames: framesOf(sourceShot), content: structuredClone(sourceShot) }));
    const included = new Set(shots.map(shot => shot.id));
    const needed = new Set(shots.flatMap(shot => refs(shot.content)));
    const snapshot: ArchivedClipShots = {
        version: 2, targetId: group.id, fpsNum: Number(source.fps_num ?? 24), fpsDen: Number(source.fps_den ?? 1), shots,
        utterances: structuredClone(rows(source.utterances).filter(line => needed.has(line.id))),
    };
    if (archivedClipShotsAreComplete(snapshot)
        && !rows(source.shots).some(shot => !included.has(shot.id) && refs(shot).some(id => needed.has(id)))) return snapshot;
    // An incomplete or cross-Clip source cannot prove the dialogue. Keep exactly the old, limited recovery capability.
    return { ...snapshot, version: 1, utterances: undefined, shots: shots.map(shot => ({ ...shot,
        content: Object.fromEntries(contentFields.filter(k => Object.hasOwn(shot.content, k)).map(k => [k, shot.content[k]])),
    })) };
}

/** On legacy takes a frozen plan can prove ordered cut times, but not shot text. */
export function archiveFrozenClipTiming(targetId: string, clip: Row, source: Row): ArchivedClipShots | undefined {
    const slots = rows(clip.storyboardShots);
    const fpsNum = Number(source.fps_num ?? 24), fpsDen = Number(source.fps_den ?? 1);
    if (!slots.length || slots.map(slot => slot.id).join("~") !== clip.sourceShotId) return undefined;
    const shots = slots.map(slot => ({ id: String(slot.id || ""), frames: Math.round(Number(slot.duration) * fpsNum / fpsDen) }));
    if (shots.some(({ id, frames }, i) => !id || !Number.isSafeInteger(frames) || frames <= 0
        || Math.abs(frames * fpsDen / fpsNum - Number(slots[i].duration)) > 1e-8)
        || !Number.isFinite(Number(clip.duration))
        || Math.abs(shots.reduce((sum, shot) => sum + shot.frames, 0) * fpsDen / fpsNum - Number(clip.duration)) > 1e-8) return undefined;
    return { version: 1, targetId, fpsNum, fpsDen, shots };
}

/** Replace only this Clip's dialogue. A reused ID belonging to another Clip gets a private, deterministic local ID. */
function restoreDialogue(source: Row, group: Group, local: Set<string>, shots: Row[], archived: Row[]) {
    const current = rows(source.utterances);
    if (source.utterances != null && (!Array.isArray(source.utterances) || current.length !== source.utterances.length)) return undefined;
    const liveIds = new Set(rows(source.shots).filter(s => local.has(s.id)).flatMap(refs));
    const foreignIds = new Set(rows(source.shots).filter(s => !local.has(s.id)).flatMap(refs));
    // A malformed cross-Clip utterance can't be split without changing the neighbouring Shot's speech coverage.
    if ([...liveIds].some(id => foreignIds.has(id))) return undefined;
    const reserved = new Set(archived.map(line => line.id)), mapped = new Map<string, string>();
    const used = new Set(current.filter(line => !liveIds.has(line.id)).map(line => line.id));
    for (const line of archived) {
        let id = line.id;
        if (used.has(id)) {
            const base = `UTT:${group.id}:history:${line.id}`;
            id = base;
            for (let i = 2; reserved.has(id) || used.has(id); i++) id = base + ":" + i;
        }
        mapped.set(line.id, id);
        used.add(id);
    }
    for (const shot of shots) for (const ref of rows(shot.utterance_refs)) ref.utteranceId = mapped.get(ref.utteranceId);
    const remaining = new Map(archived.map(line => {
        const id = mapped.get(line.id)!;
        return [id, { ...structuredClone(line), id }];
    }));
    // Keep the existing registry order where possible; select A twice must produce exactly the same source hash.
    const restored: Row[] = [];
    for (const line of current) {
        const item = remaining.get(line.id);
        if (item) { restored.push(item); remaining.delete(line.id); }
        else if (!liveIds.has(line.id)) restored.push(line);
    }
    return [...restored, ...remaining.values()];
}

/** Restore within this Clip's existing slots, never resurrect a deleted Shot or take one from another Clip. */
export function restoreArchivedClipShots(source: Row, group: Group, archived: unknown) {
    if (!isRow(archived)) return undefined;
    const snapshot = archived as ArchivedClipShots;
    const timing = sourceClipTiming(source, group);
    if (!timing || ![1, 2].includes(snapshot.version) || snapshot.targetId !== group.id || !Array.isArray(snapshot.shots)
        || snapshot.fpsNum !== Number(source.fps_num ?? 24) || snapshot.fpsDen !== Number(source.fps_den ?? 1)
        || snapshot.shots.length !== timing.shots.length) return undefined;
    const full = archivedClipShotsAreComplete(snapshot);
    if (snapshot.version === 2 && !full) return undefined;
    const local = new Set(timing.shots.map(s => s.id)), ids = snapshot.shots.map(s => s?.id);
    const declared = rows(source.segments).filter(s => s.id === group.id && Array.isArray(s.shot_ids));
    if (declared.length !== 1 || ids.some(id => !local.has(id)) || new Set(ids).size !== local.size
        || rows(source.segments).some(s => s.id !== group.id && Array.isArray(s.shot_ids) && s.shot_ids.some((id: string) => local.has(id)))) return undefined;

    const all = rows(source.shots), positions = all.flatMap((s, i) => local.has(s.id) ? [i] : []);
    if (all.length !== source.shots.length || positions.length !== local.size
        || positions.some((p, i) => p !== positions[0] + i)) return undefined;
    const original = new Map(timing.shots.map(s => [s.id, s.sourceShot]));
    const replacements: Row[] = [];
    for (const [i, shot] of snapshot.shots.entries()) {
        if (!shot || !Number.isSafeInteger(shot.frames) || shot.frames <= 0) return undefined;
        const current = original.get(shot.id)!, slot = all[positions[i]];
        if (!full && (shot.id !== timing.shots[i].id || shot.id !== slot.id)) return undefined;
        const row = full ? structuredClone(shot.content!) : { ...current };
        if (source.prompt_assembly?.version === 2) {
            row.duration_frames = shot.frames;
            // Other Clips can legitimately have moved the whole Clip. Its episode placement isn't part of a take.
            for (const key of ["story_order", "timeline_id"]) {
                if (Object.hasOwn(slot, key)) row[key] = slot[key]; else delete row[key];
            }
        } else if (shot.id !== slot.id || shot.frames !== framesOf(current)
            || (full && (row.start_frame !== current.start_frame || row.end_frame !== current.end_frame))) return undefined;
        if (!full && isRow(shot.content)) for (const key of contentFields) {
            if (Object.hasOwn(shot.content, key)) row[key] = structuredClone(shot.content[key]); else delete row[key];
        }
        replacements.push(row);
    }
    const next: Row = { ...source, shots: [...all] };
    if (full) {
        const lines = restoreDialogue(source, group, local, replacements, snapshot.utterances!);
        if (!lines) return undefined;
        if (lines.length || source.utterances !== undefined) next.utterances = lines;
        if (ids.some((id, i) => id !== declared[0].shot_ids[i])) next.segments = (source.segments as Row[])
            .map(s => s === declared[0] ? { ...s, shot_ids: ids } : s);
    }
    for (const [i, p] of positions.entries()) next.shots[p] = replacements[i];
    const restored = sourceClipTiming(next, group);
    const warning = !full ? (snapshot.shots.some(s => isRow(s.content))
        ? "此旧版本只保存了镜头时长和部分描述，未保存完整分镜与对白；其余内容保留当前值"
        : "此旧版本只保存了镜头时长，未保存分镜内容与对白；其余内容保留当前值") : undefined;
    return restored && { source: next, timing: restored, full, warning };
}

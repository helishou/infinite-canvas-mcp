import { sourceClipTiming } from "./clip-timing.js";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(row => row && typeof row === "object" && !Array.isArray(row)) : [];
const contentFields = ["title", "visual", "camera", "action", "movement", "performance", "audio", "sound"] as const;

export type ArchivedClipShots = {
    version: 1;
    targetId: string;
    fpsNum: number;
    fpsDen: number;
    shots: Array<{ id: string; frames: number; content?: Row }>;
};

export function archiveClipShots(source: Row, group: { id: string; shotIds: readonly string[] }): ArchivedClipShots | undefined {
    if (!rows(source.segments).some(row => row.id === group.id && Array.isArray(row.shot_ids))) return undefined;
    const timing = sourceClipTiming(source, group);
    if (!timing) return undefined;
    const fpsNum = Number(source.fps_num ?? 24), fpsDen = Number(source.fps_den ?? 1);
    return {
        version: 1, targetId: group.id, fpsNum, fpsDen,
        shots: timing.shots.map(({ id, sourceShot: shot }) => ({
            id,
            frames: Number(shot.duration_frames ?? (Number(shot.end_frame) - Number(shot.start_frame))),
            content: Object.fromEntries(contentFields.filter(key => Object.hasOwn(shot, key)).map(key => [key, structuredClone(shot[key])])),
        })),
    };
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

/** Restore the same Clip in place. Never resurrect deleted Shots or move a Shot from another Clip. */
export function restoreArchivedClipShots(source: Row, group: { id: string; shotIds: readonly string[] }, archived: unknown) {
    if (!archived || typeof archived !== "object") return undefined;
    const snapshot = archived as Partial<ArchivedClipShots>;
    const timing = sourceClipTiming(source, group);
    if (!timing || snapshot.version !== 1 || snapshot.targetId !== group.id || !Array.isArray(snapshot.shots)
        || snapshot.fpsNum !== Number(source.fps_num ?? 24) || snapshot.fpsDen !== Number(source.fps_den ?? 1)
        || snapshot.shots.length !== timing.shots.length) return undefined;
    const replacements = new Map<string, Row>();
    for (const [index, current] of timing.shots.entries()) {
        const shot = snapshot.shots[index];
        if (!shot || shot.id !== current.id || !Number.isSafeInteger(shot.frames) || shot.frames <= 0) return undefined;
        const row = { ...current.sourceShot };
        // Legacy source uses absolute windows: do not move cuts across unrelated timeline rows.
        if (source.prompt_assembly?.version !== 2 && shot.frames !== Math.round(current.duration * snapshot.fpsNum / snapshot.fpsDen)) return undefined;
        if (source.prompt_assembly?.version === 2) row.duration_frames = shot.frames;
        if (shot.content && typeof shot.content === "object" && !Array.isArray(shot.content)) {
            for (const key of contentFields) {
                if (Object.hasOwn(shot.content, key)) row[key] = structuredClone(shot.content[key]);
                else delete row[key];
            }
        }
        replacements.set(current.id, row);
    }
    const next = { ...source, shots: rows(source.shots).map(row => replacements.get(row.id) ?? row) };
    const restored = sourceClipTiming(next, group);
    return restored && { source: next, timing: restored, full: snapshot.shots.every(shot => !!shot.content && typeof shot.content === "object" && !Array.isArray(shot.content)) };
}

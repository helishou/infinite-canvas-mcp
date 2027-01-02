// A production Clip owns membership only. Sum integer Shot frames before converting
// the total; frame grids used by individual encoders are a separate contract.
type Row = Record<string, any>;
export const FORMAL_CLIP_MAX_SECONDS = 15;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];

export function sourceClipTiming(source: Row, group: { id?: string; shotIds: readonly string[] }) {
    const declared = group.id ? rows(source.segments).find(row => row.id === group.id)?.shot_ids : undefined;
    const shotIds: readonly string[] = Array.isArray(declared) ? declared.map(String) : group.shotIds;
    const numerator = Number(source.fps_num ?? 24), denominator = Number(source.fps_den ?? 1);
    if (!(Number.isFinite(numerator) && numerator > 0 && Number.isFinite(denominator) && denominator > 0)) return undefined;
    if (!shotIds.length || new Set(shotIds).size !== shotIds.length) return undefined;
    const byId = new Map(rows(source.shots).map(shot => [String(shot.id), shot]));
    let total = 0;
    const shots = [];
    for (const id of shotIds) {
        const sourceShot = byId.get(id);
        if (!sourceShot || (source.prompt_assembly?.version === 2 && sourceShot.duration_frames == null)) return undefined;
        // Older source formats stored a half-open frame window instead.
        const frames = Number(sourceShot.duration_frames ?? (Number(sourceShot.end_frame) - Number(sourceShot.start_frame)));
        if (!Number.isSafeInteger(frames) || frames <= 0) return undefined;
        total += frames;
        shots.push({ id, sourceShot, duration: frames * denominator / numerator });
    }
    return { duration: total * denominator / numerator, shots };
}

/** A matching total does not prove the right cut: both the ordered Shot IDs and their individual windows must match. */
export function matchesSourceClipTiming(clip: Row | undefined, timing: ReturnType<typeof sourceClipTiming>) {
    if (!clip || !timing || Number(clip.duration) !== timing.duration
        || clip.sourceShotId !== timing.shots.map(shot => shot.id).join("~")) return false;
    const slots = rows(clip.storyboardShots);
    return slots.length === timing.shots.length && timing.shots.every((shot, i) =>
        slots[i]?.id === shot.id && Number(slots[i]?.duration) === shot.duration);
}

/** Keep a slot's reference only on the same Shot; timing and order come from source. */
export function timedStoryboardSlots(timing: NonNullable<ReturnType<typeof sourceClipTiming>>, previous: unknown) {
    const byId = new Map(rows(previous).map(slot => [String(slot.id), slot]));
    return timing.shots.map(({ id, duration }) => ({ ...byId.get(id), id, duration }));
}

/** Authoring invariant, distinct from execution readiness: no newly authored
 * or retimed production Clip can exceed the engine's 15-second window.
 * Legacy unchanged overlength Clips remain readable and repairable. */
export function changedOverlongClips(before: Row | undefined, after: Row): Array<{id:string;seconds:number}> {
    const previous = new Map(rows(before?.segments).map(group=>[String(group.id),sourceClipTiming(before!,{id:String(group.id),shotIds:group.shot_ids||[]})]));
    return rows(after.segments).flatMap(group=>{
        const id=String(group.id), timing=sourceClipTiming(after,{id,shotIds:group.shot_ids||[]});
        if (!timing || timing.duration<=FORMAL_CLIP_MAX_SECONDS) return [];
        const old=previous.get(id);
        if (old && old.duration===timing.duration && old.shots.length===timing.shots.length
            && old.shots.every((shot,i)=>shot.id===timing.shots[i].id && shot.duration===timing.shots[i].duration)) return [];
        return [{id,seconds:timing.duration}];
    });
}

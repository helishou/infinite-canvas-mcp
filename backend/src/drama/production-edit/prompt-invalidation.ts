import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase } from "../../db.js";
import { markSegmentInputChanged, preserveReadyPromptAfterReferenceRecheck } from "../../segment-prompt-events.js";
import { record } from "./contract.js";

type Source = DirectorProduction["source"];
type Row = Record<string, unknown>;

function rows(input: unknown): Row[] {
    return Array.isArray(input) ? input.map(record) : [];
}

function index(items: Row[]) {
    return new Map(items.map(item => [String(item.id || ""), item]));
}

function changedIds(previous: Row[], current: ReadonlyMap<string, Row>) {
    const changed = new Set<string>();
    for (const row of previous) {
        const id = String(row.id || "");
        if (id && JSON.stringify(current.get(id) ?? null) !== JSON.stringify(row)) changed.add(id);
    }
    return changed;
}

/**
 * Compare saved source rows, not projected canvas values. Preserve segment order:
 * the serial tail starts after the LAST directly changed segment. Keep this pure
 * so standalone canvases and unrelated owners cannot update an episode queue.
 */
export function planPromptInvalidation(before: Source, after: Source, beforeInputs: DirectorProduction["shotInputs"] = {}, afterInputs: DirectorProduction["shotInputs"] = {}) {
    const shots = index(rows(after.shots));
    const changedShots = changedIds(rows(before.shots), shots);
    for (const id of shots.keys()) if (beforeInputs[id]?.sceneAssetId !== afterInputs[id]?.sceneAssetId) changedShots.add(id);
    const changedUtterances = changedIds(rows(before.utterances), index(rows(after.utterances)));
    for (const [id, shot] of shots) {
        if (Array.isArray(shot.utterance_refs) && shot.utterance_refs.some(ref => {
            const key = typeof ref === "string" ? ref : String(record(ref).utterance_id || record(ref).utteranceId || record(ref).id || "");
            return changedUtterances.has(key);
        })) changedShots.add(id);
    }
    const changedSubjects = changedIds(rows(before.subject_registry), index(rows(after.subject_registry)));
    if (changedSubjects.size) for (const [id, shot] of shots) {
        if (rows(shot.subject_usages).some(use => changedSubjects.has(String(use.subjectId || "")))) changedShots.add(id);
    }
    const prior = index(rows(before.segments));
    const segmentIds: string[] = [], direct: string[] = [];
    let lastChanged = -1;
    for (const segment of rows(after.segments)) {
        const id = String(segment.id || "");
        if (!id) continue;
        segmentIds.push(id);
        const shotHit = Array.isArray(segment.shot_ids) && segment.shot_ids.some(shotId => changedShots.has(String(shotId)));
        if (shotHit || JSON.stringify(prior.get(id)) !== JSON.stringify(segment)) {
            direct.push(id);
            lastChanged = segmentIds.length - 1;
        }
    }
    return { segmentIds, direct, lastChanged };
}

/** Called only inside the episode production write transaction. */
export function invalidateEpisodePrompts(db: BackendDatabase, episodeId: string, before?: Source, after?: Source, beforeInputs?: DirectorProduction["shotInputs"], afterInputs?: DirectorProduction["shotInputs"], structurallyRevalidated?: ReadonlySet<string>) {
    if (!before || !after) return;
    const { segmentIds, direct } = planPromptInvalidation(before, after, beforeInputs, afterInputs);
    const live = new Set(segmentIds);
    const deleted = rows(before.segments).map(segment => String(segment.id || "")).filter(id => id && !live.has(id));
    if (!direct.length && !deleted.length) return;
    try {
        for (const id of [...direct, ...deleted]) {
            if(live.has(id)&&structurallyRevalidated?.has(id)&&preserveReadyPromptAfterReferenceRecheck(db.db,episodeId,id))continue;
            markSegmentInputChanged(db.db, episodeId, id);
        }
        // Do not cancel other segments just because they follow the edited one.
        // Actual video dependencies are reevaluated by QueueIndex.
    } catch (error) {
        if (!(error instanceof Error) || !/no such table: episode_segment_prompt_states/i.test(error.message)) throw error;
    }
}

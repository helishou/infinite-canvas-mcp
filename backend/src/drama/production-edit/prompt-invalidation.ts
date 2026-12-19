import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase } from "../../db.js";
import { markSegmentInputChanged } from "../../segment-prompt-events.js";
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
export function planPromptInvalidation(before: Source, after: Source) {
    const shots = index(rows(after.shots));
    const changedShots = changedIds(rows(before.shots), shots);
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
export function invalidateEpisodePrompts(db: BackendDatabase, episodeId: string, before?: Source, after?: Source) {
    if (!before || !after) return;
    const { segmentIds, direct, lastChanged } = planPromptInvalidation(before, after);
    if (!direct.length) return;
    try {
        for (const id of direct) markSegmentInputChanged(db.db, episodeId, id);
        const dramaId = db.getDramaEpisode(episodeId)?.dramaId;
        if (dramaId && record(db.getSetting(`drama.pipeline.options.${dramaId}`)).independent === true) return;
        // 根治「一改全废」：上游改动不再级联把下游提示词标 stale。尾帧承接影响的是下游
        // 视频起幅（由 clip-inputs 的 inputOutdated 投影负责），而下游提示词文本源自本段
        // shot、不随上游变化；提示词过期只由 markSegmentInputChanged（本段源稿变更）决定。
        // 这里只保留对下游排队中撰写任务的取消（任务调度，非提示词状态）。
        if (lastChanged === segmentIds.length - 1) return;
        const now = new Date().toISOString();
        const cancel = db.db.prepare(`UPDATE drama_pipeline_jobs SET status='canceled', error=NULL, task_id=NULL, finished_at=?, updated_at=?
            WHERE episode_id=? AND kind='segment_prompt' AND status='queued' AND dedupe_key=?`);
        for (const id of segmentIds.slice(lastChanged + 1)) cancel.run(now, now, episodeId, `${episodeId}|${id}`);
    } catch (error) {
        // Pre-54 databases have no prompt-state table. Any other failure MUST roll the edit back.
        if (!(error instanceof Error) || !/no such table: episode_segment_prompt_states/i.test(error.message)) throw error;
    }
}

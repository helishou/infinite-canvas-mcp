import { storedJsonText } from "../json-storage.js";
import type { DatabaseSync } from "node:sqlite";

const keyFor = (episodeId: string) => "drama.agent.executionOnly." + episodeId;
function hasTable(db: DatabaseSync, name: string) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** A deliberate hand-off to the current author must survive process restarts.
 * This is authority over future automatic creation, not a deletion of history. */
export function agentEpisodeHeld(db: DatabaseSync, episodeId: string) {
    return hasTable(db, "runtime_settings") && db.prepare("SELECT value_json FROM runtime_settings WHERE key=?").get(keyFor(episodeId))?.value_json === "true";
}
export function holdAgentEpisode(db: DatabaseSync, episodeId: string) {
    db.prepare("INSERT INTO runtime_settings(key,value_json,updated_at) VALUES(?, 'true', ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at")
        .run(keyFor(episodeId), new Date().toISOString());
    // Freeze old undispatched creative rows without overwriting attempts or
    // receipts. Their manual-rescript markers must not own the Agent's scope.
    if (hasTable(db, "drama_pipeline_jobs")) db.prepare(`UPDATE drama_pipeline_jobs
        SET payload_json=json_set(payload_json,'$.agentExecutionHeld',json('true'))
        WHERE episode_id=? AND status NOT IN ('running','awaiting_review') AND kind IN ('script','assets','cast_image','prompts','segment_prompt','video')`).run(episodeId);
}
export function releaseAgentEpisode(db: DatabaseSync, episodeId: string) {
    if (hasTable(db, "runtime_settings")) db.prepare("DELETE FROM runtime_settings WHERE key=?").run(keyFor(episodeId));
    if (hasTable(db, "drama_pipeline_jobs")) db.prepare(`UPDATE drama_pipeline_jobs SET payload_json=json_remove(payload_json,'$.agentExecutionHeld')
        WHERE episode_id=? AND json_type(payload_json,'$.agentExecutionHeld') IS NOT NULL`).run(episodeId);
}
export type ExecutionBlocker = { targetId: string; code: string; message: string; action: string };
export function creativeJobBlockers(db: DatabaseSync, episodeId: string): ExecutionBlocker[] {
    if (!hasTable(db, "drama_pipeline_jobs")) return [];
    const rows = db.prepare("SELECT id,status,task_id,payload_json FROM drama_pipeline_jobs WHERE episode_id=? AND kind IN ('script','assets','cast_image','prompts','segment_prompt','video','segment_video','render') AND status IN ('running','awaiting_review','queued','failed')")
        .all(episodeId);
    const active = rows.filter(row => {
        const payload = JSON.parse(String(row.payload_json || "{}"));
        if (payload.directWrite && !row.task_id) return false;
        if (row.status === "queued" && payload.episodeRun?.executionOnly === true && !row.task_id && !payload.videoSubmission && !payload.renderInput) {
            const pendingRender = db.prepare("SELECT status FROM drama_pipeline_jobs WHERE episode_id=? AND kind='render' AND json_extract(payload_json,'$.episodeRun.operationId')=?").get(episodeId,payload.episodeRun.operationId);
            if (pendingRender && ["queued","running"].includes(String(pendingRender.status))) return true;
        }
        if (["running","awaiting_review"].includes(String(row.status))) return true;
        const taskId = row.task_id || payload.recoveryTaskId || payload.promptSubmissionId || payload.scriptExecution?.taskId || payload.videoSubmission?.command?.idempotencyKey || payload.renderRecoveryTaskId;
        if (payload.renderSubmissionPending && !taskId) return true;
        if (!taskId) return false;
        const task = hasTable(db, "tasks") && db.prepare("SELECT status,error,result_json FROM tasks WHERE id=?").get(String(taskId));
        // A missing receipt cannot prove a submitted task has finished.
        return !task || !["succeeded","failed","cancelled","canceled"].includes(String(task.status))
            || task.status === "failed" && /SUBMISSION_UNKNOWN|STATUS_UNVERIFIED|OBSERVATION_PENDING|awaiting_submission_reconciliation/i.test(String(task.error||"")+(task.result_json?storedJsonText(task.result_json):""));
    });
    const taskRows = hasTable(db,"tasks") && hasTable(db,"drama_episodes") ? db.prepare("SELECT t.id FROM tasks t JOIN drama_episodes e ON e.canvas_id=t.project_id WHERE e.id=? AND t.status IN ('queued','running','awaiting_confirmation')").all(episodeId):[];
    const batches = hasTable(db,"episode_production_batches") ? db.prepare("SELECT run_id AS id FROM episode_production_batches WHERE episode_id=? AND status IN ('pending','running','paused','awaiting_review')").all(episodeId) : [];
    return [...active,...taskRows,...batches].map(row => ({ targetId: episodeId,code:"EXECUTION_ONLY_OLD_JOB_PENDING",message:`旧作业 ${row.id} 仍有活动/待核对回执，请先收敛原任务`,action:"reconcile_original_task" }));
}
export function assertNoActiveCreativeJobs(db: DatabaseSync, episodeId: string) {
    const blockers = creativeJobBlockers(db, episodeId);
    if (blockers.length) throw new Error(blockers.map(row => row.code + ": " + row.message).join("；"));
}

import type { JobRow, PipelineRow } from "../pipeline-store.js";

/** Auto review is opt-in and CPU-only so it cannot take the video engine's GPU.
 * It is independent of technical composition success and never regenerates media. */
export function automaticDialogueAuditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.WHISPER_AUTO_AUDIT?.trim() === "1" && env.WHISPER_DEVICE?.trim().toLowerCase() === "cpu";
}

export type AutomaticDialogueAuditIntent = { renderTaskId: string; storageKey: string };
export function automaticDialogueAuditIntent(job: JobRow): AutomaticDialogueAuditIntent | undefined {
    if (job.kind !== "render" || job.status !== "succeeded" || !job.episode_id || !job.task_id) return;
    try {
        const attempts = JSON.parse(job.attempts_json);
        const result = Array.isArray(attempts) ? attempts.at(-1)?.result : undefined;
        if (result?.taskId !== job.task_id || typeof result.storageKey !== "string" || !result.storageKey.trim()) return;
        return { renderTaskId: job.task_id, storageKey: result.storageKey };
    } catch { return; }
}
export function canStartAutomaticDialogueAudit(pipeline: Pick<PipelineRow, "status"> | undefined, archived: boolean,
    job: JobRow, intent: AutomaticDialogueAuditIntent): boolean {
    const current = automaticDialogueAuditIntent(job);
    return pipeline?.status === "running" && !archived && !!current
        && current.renderTaskId === intent.renderTaskId && current.storageKey === intent.storageKey;
}

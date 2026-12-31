import type { BackendDatabase } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { FinalComposer } from "./final-composer.js";
import type { PipelineStore } from "./pipeline-store.js";
import { isWorkflowVerificationFailure } from "./pipeline/execution.js";

type Ports = {
    db: BackendDatabase;
    pipeline: PipelineStore;
    composer: Pick<FinalComposer, "recomposeIfStale">;
    events: BackendEventBus;
    onError: (episodeId: string, error: unknown) => void;
    /** Explicit opt-in for background assembly. Rendering an explicit delivery is separate. */
    enabled?: boolean;
};

/** A task's completion event can precede its production binding writeback.
 * Coalesce synchronous events and inspect committed state on the next turn.
 * A second selection arriving during concat is checked again after it settles. */
export function startFinalComposition({db, pipeline, composer, events, onError, enabled = true}: Ports) {
    if (!enabled) return { request(_episodeId: string) {}, stop() {} };
    const pending = new Set<string>();
    const active = new Set<string>();
    let stopped = false;
    function request(episodeId: string) {
        if (stopped || !episodeId || pending.has(episodeId)) return;
        pending.add(episodeId);
        if (!active.has(episodeId)) queueMicrotask(() => void drain(episodeId));
    }
    // Continuous repairs often adopt several corrected takes in one batch. Let their
    // selection writebacks settle before reading the manifest, so one final composition
    // covers the whole batch instead of rendering an intermediate version for each take.
    const settleMs = Math.max(0, Number(process.env.IC_FINAL_COMPOSE_COALESCE_MS ?? 1500) || 0);
    async function drain(episodeId: string) {
        if (stopped || active.has(episodeId)) return;
        active.add(episodeId);
        try {
            if (settleMs) await new Promise(resolve => setTimeout(resolve, settleMs));
            pending.delete(episodeId);
            if (stopped) return;
            const episode = db.getDramaEpisode(episodeId);
            if (!episode?.canvasId || pipeline.get(episode.dramaId)?.status === "paused") return;
            // Scheduled delivery owns its render. A running concat is also
            // protected even if it came from the ordinary pipeline.
            if (pipeline.episodeRenderPending(episodeId)) return;
            // An invalidated/failed frozen delivery still owns its old assembly
            // authorization. A background event must never reinterpret the
            // selected archives as approval to publish a mixed new final.
            const renderRows = pipeline.listJobs(episode.dramaId).filter(row => row.episode_id === episodeId && row.kind === "render");
            if (renderRows.some(row => ["failed", "canceled"].includes(row.status) && Boolean(pipeline.jobPayload(row).episodeRun))) return;
            const scopes = pipeline.scopedRenders(episode.dramaId);
            if (scopes.some(row => ["queued", "running"].includes(row.status)) && !scopes.some(row => row.episode_id === episodeId)) return;

            if (db.db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND kind IN ('canvas-h3-run','canvas-video') AND status IN ('queued','running','awaiting_confirmation') LIMIT 1").get(episode.canvasId)) return;
            const jobs = pipeline.listEpisodeSegmentJobs(episode.dramaId, episodeId);
            if (jobs.some(job => job.kind === "segment_video" && (["queued","running"].includes(job.status) || isWorkflowVerificationFailure(job)))) return;
            // Required members of an admitted multi-segment repair may fail while
            // their old selected archives remain playable. Do not publish that
            // intermediate mix on a completion event; retry/explicit cancellation
            // resolves the batch. Ignore historical rows superseded by newer owners.
            if (pipeline.failedRepairBatchMembers(episodeId).length) return;
            const result = await composer.recomposeIfStale(episodeId);
            if (result.status === "failed") onError(episodeId, result.error);
        } catch (error) { onError(episodeId, error); }
        finally {
            active.delete(episodeId);
            if (!stopped && pending.has(episodeId)) queueMicrotask(() => void drain(episodeId));
        }
    }

    const unsubscribe = events.subscribe(event => {
        if (stopped) return;
        const payload = event.payload as Record<string, any> | undefined;
        if (event.type === "task.completed" || event.type === "task.failed" || event.type === "task.cancelled" || (event.type === "task.updated" && payload?.status === "cancelled")) {
            if (!payload || !["canvas-h3-run","canvas-video"].includes(String(payload.kind))) return;
            const projectId = String(payload.projectId || payload.input?.projectId || payload.params?.canvasBinding?.projectId || "");
            const episode = projectId && db.getDramaEpisodeByCanvasId(projectId);
            if (episode) request(episode.id);
        } else if (event.type === "canvas.updated" && event.entityId) {
            // Includes late output adoption and explicit version changes.
            // Do not rescan on progress, prompt, tail-frame or view-only edits.
            if (!Array.isArray(payload?.operations) || !payload.operations.some((op: Record<string, any>) =>
                op.type === "update_h3_segment" && ["resultStorageKey","generationLogId"].some(key => Object.hasOwn(op.patch || {}, key)))) return;
            const episode = db.getDramaEpisodeByCanvasId(event.entityId);
            if (episode) request(episode.id);
        } else if (event.type === "production.segment-video.settled" && event.entityId) {
            request(event.entityId);
        }
    });
    return {
        request,
        stop() { stopped = true; pending.clear(); unsubscribe(); },
    };
}

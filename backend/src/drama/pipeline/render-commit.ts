import { statSync } from "node:fs";
import type { BackendDatabase } from "../../db.js";
import { recordTake } from "../clip-video-versions.js";
import { collectFinalClips, productionRenderManifest, renderReadiness } from "../final-composer.js";
import { productionSubtitleTracks } from "../jianying-export.js";
import type { JobRow, PipelineStore } from "../pipeline-store.js";
import type { EpisodeProductionService } from "../production.js";

/** Only a completed, archived concat of this exact episode's current ordered Clips
 * may become its final. No task submission is reachable from this function. */
export function renderCommit(db: BackendDatabase, production: EpisodeProductionService, store: PipelineStore) {
    return async (job: JobRow) => {
        const episodeId = job.episode_id, taskId = job.task_id;
        const payload = store.jobPayload(job);
        const input = payload.renderInput as Record<string, unknown> | undefined;
        if (!episodeId || !taskId || job.kind !== "render" || job.status !== "running" || payload.directWrite
            || payload.recoveryTaskId !== taskId || input?.taskId !== taskId || !Number.isSafeInteger(input.revision)
            || (payload.episodeId && payload.episodeId !== episodeId) || !store.isCurrentJob(job)) {
            throw new Error("缺少本次合成的任务或制作稿凭证，拒绝写回");
        }
        const current = production.get(episodeId);
        const task = db.getTask(taskId);
        const media = task?.result?.media as Record<string, unknown> | undefined;
        const storageKey = typeof media?.storageKey === "string" ? media.storageKey : "";
        if (!task || task.id !== taskId || task.kind !== "video-concat" || task.status !== "succeeded" || task.params.layout !== "sequence"
            || !storageKey || (payload.renderRecoveryStorageKey && (payload.renderRecoveryTaskId !== taskId
                || payload.renderRecoveryStorageKey !== storageKey))) throw new Error("合成任务与成片凭证不一致");

        const manifest = productionRenderManifest(current);
        const operationId = "pipeline-render-" + taskId;
        const prior = current.draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
        const committed = prior?.taskId === taskId && prior?.storageKey === storageKey
            && current.revision === Number(input.revision) + 1 && !!production.operationReceipt(episodeId, operationId);
        if (!committed && current.revision !== input.revision) throw new Error("制作稿已变更，保留当前成片");

        // EpisodeProductionService accepts stale bases for ordinary edits. Recheck inside
        // its write transaction too, including changes that don't bump production.revision.
        const verify = () => {
            const episode = db.getDramaEpisode(episodeId);
            if (!store.isCurrentJob(job) || !episode?.canvasId || episode.dramaId !== job.drama_id
                || episode.canvasId !== input.canvasId || (episode.finalResource !== storageKey
                    && (committed || episode.finalResource !== input.previousFinal))) throw new Error("合成归属或成片已变更，保留当前结果");
            const canvas = db.getCanvasProject(episode.canvasId);
            const clips = collectFinalClips(canvas, manifest);
            const liveTask = db.getTask(taskId);
            if (liveTask?.kind !== "video-concat" || liveTask.status !== "succeeded" || liveTask.params.layout !== "sequence"
                || (liveTask.result?.media as Record<string, unknown> | undefined)?.storageKey !== storageKey) {
                throw new Error("合成任务回执已变更，停止写回");
            }
            const { videos, durations } = liveTask.input;
            if (!clips.length || (manifest && renderReadiness(canvas, manifest.groups, manifest.sources).missing)
                || !Array.isArray(videos) || !Array.isArray(durations)
                || videos.length !== clips.length || durations.length !== clips.length
                || clips.some(({ storageKey, duration }, i) => videos[i] !== storageKey || durations[i] !== duration)) {
                throw new Error("分段视频、顺序或时长已变更，保留当前结果");
            }
            const archived = db.getMediaFile(storageKey);
            const file = archived && statSync(archived.filePath, { throwIfNoEntry: false });
            if (!file?.isFile() || !archived?.mimeType.startsWith("video/") || file.size <= 0 || file.size !== archived.bytes) {
                throw new Error("成片未完整归档，无法写回");
            }
            return clips.length;
        };
        const videos = verify();
        if (!committed) {
            const source = current.draft.director?.source || current.published?.director?.source || {};
            const subtitleSrt = productionSubtitleTracks(source).map(track => track.srt).filter(Boolean).join("\n");
            const finalResource = { taskId, storageKey, at: task.updatedAt, stale: false, subtitleSrt };
            await production.edit(episodeId, {
                operationId, expectedRevision: current.revision,
                ops: [{ type: "set_director_workflow", patch: { finalResource } }],
            }, undefined, false, next => {
                const written = next.draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
                if (next.revision !== current.revision + 1 || written?.taskId !== taskId || written?.storageKey !== storageKey) {
                    throw new Error("合成期间制作稿已变化，停止写回");
                }
                verify();
                db.setEpisodeFinalResource(episodeId, { storageKey, stale: false, subtitleSrt });
                recordTake(db, { episodeId, ownerId: "final:" + episodeId, kind: "final", storageKey, taskId });
            });
        }
        return { taskId, storageKey, videos };
    };
}

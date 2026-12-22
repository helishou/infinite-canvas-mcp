import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { H3RunPlanner } from "../../canvas/h3-run-planner.js";
import type { BackendDatabase } from "../../db.js";
import { createStores } from "../../stores/index.js";
import { recordTake } from "../clip-video-versions.js";
import { finalClipManifest } from "../final-compose-guards.js";
import { resolveCurrentFinalSelection, type SelectedRenderClip } from "../final-composer.js";
import { productionSubtitleTracks } from "../jianying-export.js";
import type { JobRow, PipelineStore } from "../pipeline-store.js";
import type { EpisodeProductionService } from "../production.js";
import { isLegacyTaskObservationError } from "./execution.js";

import { assertHostedInputs, hostedSelectionProject, type HostedIntent } from "./hosted-render-proof.js";

export const RENDER_INPUT_VERSION = 1;

/** Submission and adoption share the same authority for ordered, current Clip inputs. */
export function renderCommit(db: BackendDatabase, production: EpisodeProductionService, store: PipelineStore) {
    const planner = new H3RunPlanner(createStores(db));
    const readEpisode = (episodeId: string) => db.db.prepare("SELECT drama_id, canvas_id, final_resource FROM drama_episodes WHERE id=?")
        .get(episodeId) as { drama_id: string; canvas_id: string | null; final_resource: string | null } | undefined;
    function readInputs(job: JobRow) {
        const episodeId = job.episode_id;
        const episode = episodeId && readEpisode(episodeId);
        if (!episodeId || !episode || !episode.canvas_id || episode.drama_id !== job.drama_id) {
            throw new Error("RENDER_OWNER_MISMATCH: 分集或画布归属不一致");
        }
        const current = production.get(episodeId);
        const hosted = store.jobPayload(job).hostedRender as HostedIntent | undefined;
        const view = hostedSelectionProject(db, production, episodeId, db.getCanvasProject(episode.canvas_id), current.draft.director?.sourceHash, hosted);
        const selection = resolveCurrentFinalSelection(episodeId, current, view, planner);
        if (selection.reason || !selection.clips.length) {
            throw new Error(`RENDER_SEGMENTS_NOT_READY: 正式分段缺少可核验的当前视频（${selection.reason || "no-videos"}），暂不合成`);
        }
        if (hosted) assertHostedInputs(db, production, episodeId, episode.canvas_id, hosted, selection.clips);
        return { version: RENDER_INPUT_VERSION, canvasId: episode.canvas_id, revision: current.revision,
            previousFinal: episode.final_resource || "", clips: selection.clips };
    }

    async function commit(job: JobRow) {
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

        const hosted = payload.hostedRender as HostedIntent | undefined;
        const measured = task.result?.technicalVerification as {sha256?: string; hasAudio?: boolean; width?: number; height?: number; durationMs?: number; sourceMedia?: unknown[]} | undefined;
        const operationId = "pipeline-render-" + taskId;
        const prior = current.draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
        const committed = prior?.taskId === taskId && prior?.storageKey === storageKey
            && current.revision === Number(input.revision) + 1 && !!production.operationReceipt(episodeId, operationId);
        const verifyOwner = (expectedFinal: unknown) => {
            const episode = readEpisode(episodeId);
            if (!store.isCurrentJob(job) || !episode?.canvas_id || episode.drama_id !== job.drama_id
                || episode.canvas_id !== input.canvasId || (episode.final_resource || "") !== expectedFinal) {
                throw new Error("合成归属或成片已变更，保留当前结果");
            }
            return episode.canvas_id;
        };
        const verifyArchive = () => {
            const archived = db.getMediaFile(storageKey);
            const file = archived && statSync(archived.filePath, { throwIfNoEntry: false });
            if (!file?.isFile() || !archived?.mimeType.startsWith("video/") || file.size <= 0 || file.size !== archived.bytes) {
                throw new Error("成片未完整归档，无法写回");
            }
            if (hosted && (!measured?.sha256 || measured.sha256 !== archived.sha256 || measured.hasAudio !== true
                || measured.width !== archived.width || measured.height !== archived.height || measured.durationMs !== archived.durationMs
                || !Array.isArray(measured.sourceMedia) || measured.sourceMedia.length !== hosted.clips.length
                || (hosted.format && (measured.width !== hosted.format.width || measured.height !== hosted.format.height)))) {
                throw new Error("整集输出缺少归档校验和或实测音画规格");
            }
        };
        // Old receipts can finish bookkeeping for an already committed final.
        // Never retrofit a snapshot for a task that has not been adopted.
        if (committed) {
            verifyOwner(storageKey);
            verifyArchive();
            return { taskId, storageKey, videos: Array.isArray(task.input.videos) ? task.input.videos.length : 0 };
        }
        if (input.version !== RENDER_INPUT_VERSION || !Array.isArray(input.clips) || !input.clips.length) {
            throw new Error("RENDER_INPUT_UNVERIFIED: 原任务缺少提交时的片段与所选版本凭证，归档已保留，未采用为当前成片");
        }
        if (current.revision !== input.revision) throw new Error("制作稿已变更，保留当前成片");

        // Recheck inside the write transaction, including canvas-only edits and
        // switching between takes that share the same archived bytes.
        const verify = (snapshot: ReturnType<EpisodeProductionService["get"]>) => {
            const canvasId = verifyOwner(input.previousFinal);
            const view = hostedSelectionProject(db, production, episodeId, db.getCanvasProject(canvasId), snapshot.draft.director?.sourceHash, hosted);
            const selection = resolveCurrentFinalSelection(episodeId, snapshot, view, planner);
            const liveTask = db.getTask(taskId);
            if (liveTask?.kind !== "video-concat" || liveTask.status !== "succeeded" || liveTask.params.layout !== "sequence"
                || (liveTask.result?.media as Record<string, unknown> | undefined)?.storageKey !== storageKey) {
                throw new Error("合成任务回执已变更，停止写回");
            }
            const { videos, durations } = liveTask.input;
            if (selection.reason || !isDeepStrictEqual(selection.clips, input.clips)
                || !Array.isArray(videos) || !Array.isArray(durations)
                || videos.length !== selection.clips.length || durations.length !== selection.clips.length
                || selection.clips.some(({ storageKey, duration }, i) => videos[i] !== storageKey || durations[i] !== duration)) {
                throw new Error("分段顺序、时长或所选视频版本已变更，保留当前结果");
            }
            verifyArchive();
            if (hosted) assertHostedInputs(db, production, episodeId, canvasId, hosted, selection.clips);
            return selection.clips.length;
        };
        const videos = verify(current);
        const source = current.draft.director?.source || current.published?.director?.source || {};
        const subtitleSrt = productionSubtitleTracks(source).map(track => track.srt).filter(Boolean).join("\n");
        const selected = input.clips as SelectedRenderClip[];
        const manifest = finalClipManifest(selected);
        const clipManifest = hosted ? { ...manifest, clips: manifest.clips.map((clip,i) => ({
            ...clip, sourceTaskId: selected[i].sourceTaskId, runTaskId: hosted.clips[i].sourceTaskId,
        })) } : manifest;
        const finalResource = { taskId, storageKey, at: task.updatedAt, stale: false, subtitleSrt, clipManifest,
            ...(hosted ? { runId: hosted.runId, technicalVerification: measured, durationSec: measured!.durationMs! / 1000 } : {}) };
        await production.edit(episodeId, {
            operationId, expectedRevision: current.revision,
            ops: [{ type: "set_director_workflow", patch: { finalResource } }],
        }, undefined, false, next => {
            const written = next.draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
            if (next.revision !== current.revision + 1 || written?.taskId !== taskId || written?.storageKey !== storageKey) {
                throw new Error("合成期间制作稿已变化，停止写回");
            }
            verify(next);
            db.setEpisodeFinalResource(episodeId, { storageKey, stale: false, subtitleSrt });
            recordTake(db, { episodeId, ownerId: "final:" + episodeId, kind: "final", storageKey, taskId });
        });
        return { taskId, storageKey, videos };
    }
    function taskDefinitelyFailed(taskId: string) {
        const task = db.getTask(taskId);
        return task?.kind === "video-concat" && (task.status === "failed" || task.status === "cancelled")
            && !isLegacyTaskObservationError(task.error);
    }
    return Object.assign(commit, { readInputs, taskDefinitelyFailed });
}

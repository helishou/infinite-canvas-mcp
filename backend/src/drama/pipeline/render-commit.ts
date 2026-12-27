import { createReadStream, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { probeMedia } from "../../engine-contract/media-tools.js";
import { dramaVideoResolutionToH3, dramaVideoPixels } from "@basketikun/canvas-agent/drama/video-resolution";
import type { EpisodeVideoRequest } from "../pipeline.js";
import { isDeepStrictEqual } from "node:util";
import { H3RunPlanner } from "../../canvas/h3-run-planner.js";
import type { BackendDatabase } from "../../db.js";
import { createStores } from "../../stores/index.js";
import { recordTake } from "../clip-video-versions.js";
import { finalClipManifest, finalTechnicalProof, sequenceConcatMatches } from "../final-compose-guards.js";
import { resolveCurrentFinalSelection, resolveSelectedFinalSelection, type SelectedRenderClip } from "../final-composer.js";
import { productionSubtitleTracks } from "../jianying-export.js";
import type { JobRow, PipelineStore } from "../pipeline-store.js";
import type { EpisodeProductionService } from "../production.js";
import { isLegacyTaskObservationError } from "./execution.js";


export const RENDER_INPUT_VERSION = 1;

/** Submission and adoption share the same authority for ordered, current Clip inputs. */
export function renderCommit(db: BackendDatabase, production: EpisodeProductionService, store: PipelineStore) {
    const planner = new H3RunPlanner(createStores(db));
    const readEpisode = (episodeId: string) => db.db.prepare("SELECT drama_id, canvas_id, final_resource FROM drama_episodes WHERE id=?")
        .get(episodeId) as { drama_id: string; canvas_id: string | null; final_resource: string | null } | undefined;
    const activeVideos = (canvasId: string) => !!db.db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND kind IN ('canvas-h3-run','canvas-video') AND status IN ('queued','running','awaiting_confirmation') LIMIT 1").get(canvasId);
    function selectedRenderReady(episodeId: string) {
        const episode = readEpisode(episodeId);
        if (!episode?.canvas_id || activeVideos(episode.canvas_id)) return false;
        const current = production.get(episodeId);
        if (current.archivedAt) return false;
        return !resolveSelectedFinalSelection(episodeId, current, db.getCanvasProject(episode.canvas_id), db).reason;
    }
    function readInputs(job: JobRow) {
        const episodeId = job.episode_id;
        const episode = episodeId && readEpisode(episodeId);
        if (!episodeId || !episode || !episode.canvas_id || episode.drama_id !== job.drama_id) {
            throw new Error("RENDER_OWNER_MISMATCH: 分集或画布归属不一致");
        }
        const current = production.get(episodeId);
        const payload = store.jobPayload(job);
        if (current.archivedAt || (!payload.episodeRun && activeVideos(episode.canvas_id)))
            throw new Error("RENDER_SEGMENTS_NOT_READY: 等待正式分段已选归档全部就绪");
        const project = db.getCanvasProject(episode.canvas_id);
        const selection = payload.episodeRun ? resolveCurrentFinalSelection(episodeId, current, project, planner, db)
            : resolveSelectedFinalSelection(episodeId, current, project, db);
        if (selection.reason || !selection.clips.length) {
            throw new Error(`RENDER_SEGMENTS_NOT_READY: 正式分段缺少可核验的当前视频（${selection.reason || "no-videos"}），暂不合成`);
        }
        const plan = payload.episodeRun as EpisodeVideoRequest & { canvasId: string; sourceHash?: string } | undefined;
        let verification;
        if (plan) {
            if (episode.canvas_id !== plan.canvasId || (plan.sourceHash && plan.sourceHash !== current.draft.director?.sourceHash)
                || !isDeepStrictEqual(payload.renderTargets, selection.clips.map(c => c.targetId))) throw new Error("整集生成后分镜或画布已变化，请核对本集");
            const nativeFrames = selection.clips.map(clip => {
                const file = db.getMediaFile(clip.storageKey);
                if (!file?.width || !file.height) throw new Error("缺少原片尺寸，无法核实交付规格");
                return { width: file.width, height: file.height };
            });
            const horizontal = nativeFrames[0].width >= nativeFrames[0].height;
            const tier = plan.resolution && dramaVideoResolutionToH3(plan.resolution, horizontal ? "16:9" : "9:16");
            if (tier) {
                const expected = dramaVideoPixels(tier.aspectRatio, tier.megapixels);
                if (!expected || nativeFrames.some(f => f.width !== expected.width || f.height !== expected.height))
                    throw new Error("段视频与指定分辨率不一致，未合成");
                const short = tier.shortSide, long = Math.round(short * 8 / 9) * 2;
                verification = { nativeFrames, frame: horizontal ? { width: long, height: short } : { width: short, height: long } };
            } else verification = { nativeFrames };
        }
        return { version: RENDER_INPUT_VERSION, canvasId: episode.canvas_id, revision: current.revision, ...(verification ? {verification} : {}),
            previousFinal: episode.final_resource || "", clips: selection.clips };
    }

    /** A previously adopted final may satisfy a newly claimed ordinary render
     * without any new FFmpeg submission. Frozen delivery still requires its own
     * run receipt and technical verification. A missing/unknown original
     * submission must be reconciled separately, not superseded here. */
    async function reuseSelectedFinal(job: JobRow, input: ReturnType<typeof readInputs>, reconcileQueued?: () => boolean) {
        const episodeId = job.episode_id;
        const payload = store.jobPayload(job);
        if (!episodeId || job.kind !== "render" || (job.status !== "running" && !(job.status === "queued" && reconcileQueued)) || payload.episodeRun || job.task_id
            || payload.renderInput || payload.renderKey || payload.renderSubmissionPending || payload.renderRecoveryTaskId
            || payload.renderRecoveryStorageKey || payload.recoveryTaskId) return;
        const expectedManifest = finalClipManifest(input.clips);
        const readFinal = () => {
            const current = production.get(episodeId);
            if (current.archivedAt) return;
            const final = current.draft.director?.workflow.finalResource as Record<string, any> | undefined;
            const episode = readEpisode(episodeId);
            const key = final?.storageKey;
            if (!key || (episode?.final_resource || key) !== key || episode?.canvas_id !== input.canvasId
                || final.stale === true || !isDeepStrictEqual(final.clipManifest, expectedManifest)) return;
            // A single-Clip direct adoption is the only legitimate taskless final.
            const taskId = typeof final.taskId === "string" && final.taskId ? final.taskId : null;
            if (taskId ? !sequenceConcatMatches(db.getTask(taskId), key, input.clips)
                : input.clips.length !== 1 || key !== input.clips[0].storageKey) return;
            const archive = db.getMediaFile(key);
            try {
                const stat = archive && statSync(archive.filePath, {throwIfNoEntry: false});
                if (!archive?.mimeType.startsWith("video/") || !stat?.isFile() || stat.size <= 0 || stat.size !== archive.bytes) return;
                return {key, taskId, at: final.at, archive, identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]};
            } catch { return; }
        };
        const prior = readFinal();
        if (!prior) return;
        try {
            if (prior.archive.sha256) {
                const hash = createHash("sha256");
                for await (const chunk of createReadStream(prior.archive.filePath)) hash.update(chunk);
                if (hash.digest("hex") !== prior.archive.sha256) return;
            }
            const info = await probeMedia(prior.archive.filePath);
            if (!info?.width || !info.height || !info.durationMs) return;
        } catch { return; }
        const result = {taskId: prior.taskId, storageKey: prior.key, videos: input.clips.length, reusedFinal: true};
        // The same SQLite ledger sees both job and production. Recheck exact
        // selection and file identity inside the write lock; never adopt a
        // different final or overwrite unrelated edits.
        const accepted = store.commitCurrentJob(job, () => {
            if (reconcileQueued && !reconcileQueued()) return false;
            const fresh = readInputs(job);
            if (!isDeepStrictEqual(fresh.clips, input.clips) || !isDeepStrictEqual(readFinal(), prior)) return false;
            if (job.status === "queued") {
                // No claim/attempt or new task. Keep the original finish
                // evidence and append the adoption receipt separately.
                const at = new Date().toISOString();
                store.setSegmentJobState(job.id, "succeeded", null, prior.taskId, at);
                store.appendAttemptRecord(job.id, {at, attempt: job.attempt, result});
                store.setJobRecovery(job.id, {lastDependencyWait: undefined, retryAfter: undefined});
            } else {
                if (prior.taskId) store.markRunning(job.id, prior.taskId);
                store.setJobRecovery(job.id, {lastDependencyWait: undefined, retryAfter: undefined});
                store.succeed(job.id, result);
            }
            return true;
        });
        if (accepted) return result;
        // The attempted adoption raced another edit/claim. Do not submit a
        // new concat using the pre-probe snapshot.
        throw new Error("RENDER_SEGMENTS_NOT_READY: 合成核对期间选定版本已变化，请重新核对");
    }

    /** Only adoption of an exact already committed final (no fallback to concat). */
    async function reconcileSelectedFinal(job: JobRow, allowed: () => boolean) {
        if (job.status !== "queued" || !allowed()) return;
        const payload = store.jobPayload(job);
        if (payload.episodeRun || payload.renderSubmissionPending || payload.renderInput || payload.renderRecoveryTaskId
            || payload.renderRecoveryStorageKey || payload.recoveryTaskId || payload.renderKey || job.task_id) return;
        try { return await reuseSelectedFinal(job, readInputs(job), allowed); }
        catch { return; }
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
            const project = db.getCanvasProject(canvasId);
            const selection = payload.episodeRun ? resolveCurrentFinalSelection(episodeId, snapshot, project, planner, db)
                : resolveSelectedFinalSelection(episodeId, snapshot, project, db);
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
            return selection.clips.length;
        };
        const videos = verify(current);
        const source = current.draft.director?.source || current.published?.director?.source || {};
        const subtitleSrt = productionSubtitleTracks(source).map(track => track.srt).filter(Boolean).join("\n");
        const selected = input.clips as SelectedRenderClip[];
        const manifest = finalClipManifest(selected);
        const proof = finalTechnicalProof(task,db.getMediaFile(storageKey));
        if (payload.episodeRun && (!proof
            || !isDeepStrictEqual(input.verification, task.params.verification))) throw new Error("合成文件与交付校验记录不符");
        const finalResource = { taskId, storageKey, at: task.updatedAt, stale: false, subtitleSrt, clipManifest: manifest,
            ...(proof?.durationMs ? {durationSec: proof.durationMs / 1000, technicalVerification: proof} : {}) };
        await production.edit(episodeId, {
            operationId, expectedRevision: current.revision,
            ops: [{ type: "set_director_workflow", patch: { finalResource } }],
        }, undefined, false, next => {
            const written = next.draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
            if (next.revision !== current.revision + 1 || written?.taskId !== taskId || written?.storageKey !== storageKey) {
                throw new Error("合成期间制作稿已变化，停止写回");
            }
            verify(next);
            if (!isDeepStrictEqual(finalTechnicalProof(db.getTask(taskId),db.getMediaFile(storageKey)),proof)) throw new Error("成片核验记录已变化");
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
    return Object.assign(commit, { readInputs, taskDefinitelyFailed, selectedRenderReady, reuseSelectedFinal, reconcileSelectedFinal });
}

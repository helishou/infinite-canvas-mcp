import { isDeepStrictEqual } from "node:util";
import { commandFingerprint } from "../../canvas/collaboration.js";
import type { BackendDatabase } from "../../db.js";
import type { DeliveryFrame, VideoConcatBackend } from "../../engine-contract/video-concat.js";
import type { PipelineStore, JobRow } from "../pipeline-store.js";
import type { EpisodeProductionService } from "../production.js";
import type { HostedClip, HostedIntent } from "./hosted-render-proof.js";
import { renderCommit } from "./render-commit.js";

export type HostedRenderResult = { status: "composing" | "completed" | "failed"; jobId: string; taskId?: string; storageKey?: string; error?: string };
export function createHostedRender(db: BackendDatabase, production: EpisodeProductionService, store: PipelineStore, concat: Pick<VideoConcatBackend,"run">) {
    const adopt = renderCommit(db, production, store);
    const inFlight = new Map<string, Promise<HostedRenderResult>>();
    async function advance(episodeId: string, jobId: string, hostedRender: HostedIntent, retry: boolean): Promise<HostedRenderResult> {
        const episode = db.getDramaEpisode(episodeId);
        if (!episode?.canvasId || !episode.dramaId) return { status: "failed", jobId, error: "分集或画布不存在" };
        let job = store.job(jobId);
        if (!job) {
            store.enqueue({ id: jobId, dedupeKey: jobId, kind: "render", stage: "hosted_render", dramaId: episode.dramaId, episodeId,
                label: "整集托管 · 成片", payload: { hostedRender } });
            job = store.job(jobId)!;
        }
        if (job.stage !== "hosted_render" || job.episode_id !== episodeId || !isDeepStrictEqual(store.jobPayload(job).hostedRender, hostedRender))
            return { status: "failed", jobId, error: "运行已绑定不同的分段、任务或交付规格" };
        let taskId = job.task_id || undefined;
        const state = () => ({ jobId, ...(taskId ? { taskId } : {}) });
        if (job.status === "succeeded") {
            // Never substitute today's episode final or write it again.
            const receipt = taskId && db.getTask(taskId);
            const key = receipt && (receipt.result?.media as {storageKey?: string})?.storageKey;
            if (!key || !db.getMediaFile(key)) return { ...state(), status: "failed", error: "本轮成片回执或归档不可用" };
            return { ...state(), status: "completed", storageKey: key };
        }
        if (job.status === "canceled" || (job.status === "failed" && !retry)) return { ...state(), status: "failed", error: job.error || "本轮成片已停" };
        if (job.status === "failed") {
            const failed = job;
            const again = taskId && adopt.taskDefinitelyFailed(taskId);
            store.commitCurrentJob(failed, () => {
                const prev = store.jobPayload(failed);
                if (!store.requeueForRetry(failed)) return false;
                if (again) store.setJobRecovery(jobId, { concatAttempt: Number(prev.concatAttempt || 0) + 1 });
                return true;
            });
        }
        job = store.job(jobId)!;
        if (job.status === "queued") job = store.claimById(jobId, job) ?? store.job(jobId)!;
        if (job.status !== "running") return { ...state(), status: "composing" };
        let observed: JobRow = job;
        try {
            const payload = store.jobPayload(job);
            const read = () => adopt.readInputs(job!);
            let snapshot = payload.renderInput as (ReturnType<typeof read> & {taskId?: string}) | undefined;
            taskId = job.task_id || `${jobId}-${Number(payload.concatAttempt || 0)}`;
            if (!job.task_id) {
                const live = read();
                if (snapshot && (!isDeepStrictEqual(live.clips, snapshot.clips) || live.revision !== snapshot.revision
                    || live.previousFinal !== snapshot.previousFinal || live.canvasId !== snapshot.canvasId)) throw new Error("原分段或制作稿已更改，已保留当前成片");
                snapshot = { ...live, taskId };
                if (!store.commitCurrentJob(job, () => {
                    store.markRunning(jobId, taskId!);
                    store.setJobRecovery(jobId, { renderInput: snapshot });
                    return true;
                })) return { ...state(), status: "composing" };
                observed = store.job(jobId)!;
            }
            if (!snapshot || snapshot.taskId !== taskId) throw new Error("缺少原合成任务凭证");
            const task = await concat.run(snapshot.clips.map(c => c.storageKey), "", "auto", taskId, undefined, "sequence",
                snapshot.clips.map(c => c.duration), { frame: hostedRender.format, nativeFrames: hostedRender.clips.map(c => ({ width: c.nativeWidth, height: c.nativeHeight })) });
            if (task.status === "failed" || task.status === "cancelled") throw new Error(task.error || "合成任务已停止");
            if (task.status !== "succeeded") return { ...state(), status: "composing" };
            const result = await adopt(observed);
            if (!store.commitCurrentJob(observed, () => { store.succeed(jobId, result); return true; }))
                return { ...state(), status: "composing" };
            return { ...result, jobId, status: "completed" };
        } catch (e) {
            const error = e instanceof Error ? e.message : String(e);
            store.commitCurrentJob(observed, () => { store.fail(jobId, error); return true; });
            return { ...state(), status: "failed", error };
        }
    }
    return (episodeId: string, runId: string, clips: HostedClip[], format?: DeliveryFrame, retry = false): Promise<HostedRenderResult> => {
        const jobId = "hosted-render-" + commandFingerprint([episodeId,runId]);
        const intent: HostedIntent = {runId, clips, ...(format ? {format} : {})};
        const key = commandFingerprint([jobId,intent]);
        const prior = inFlight.get(key);
        if (prior) return prior;
        const p = advance(episodeId,jobId,intent,retry).finally(() => inFlight.delete(key));
        inFlight.set(key,p);
        return p;
    };
}

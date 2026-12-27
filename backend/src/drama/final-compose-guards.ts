import { statSync } from "node:fs";
import type { H3RunPlanner } from "../canvas/h3-run-planner.js";
import type { BackendDatabase } from "../db.js";
import type { RuntimeTask } from "../engine-contract/contracts.js";
import { recordTake } from "./clip-video-versions.js";

export type RenderClipInput = { storageKey: string; duration: number };
/** 媒体归档的实测时长（秒，毫秒取整）——合成按「实际生成」时长切，不再拿分镜计划时长裁切。 */
export function archivedDurationSeconds(durationMs: number | null | undefined): number | undefined {
    const n = Number(durationMs);
    return Number.isFinite(n) && n > 0 ? Math.round(n) / 1000 : undefined;
}
/** 清单/请求里的时长是否匹配当前片段：分镜计划秒数与实际生成秒数两种口径都认（旧成片清单记的是计划时长）。 */
export function clipDurationMatches(expected: number, planned: number, actual?: number): boolean {
    return expected === planned || (actual !== undefined && expected === actual);
}
export const clipAddress = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);

export function currentFinalClipAddresses(states: ReturnType<H3RunPlanner["selectedOutputStates"]>) {
    return new Set(states.filter(row => row.state === "current").map(row => clipAddress(row.nodeId, row.segmentId)));
}

/** New sequence receipts contain measured output metadata. Old receipts remain legacy.
 * A present but inconsistent proof must never be silently accepted as unverified. */
export function finalTechnicalProof(task: RuntimeTask | null | undefined, archive: ReturnType<BackendDatabase["getMediaFile"]>) {
    const proof = task?.result?.technicalVerification as Record<string,unknown> | undefined;
    if (!proof) return;
    if (!archive || proof.hasAudio !== true || typeof proof.durationMs !== "number" || !Number.isFinite(proof.durationMs) || proof.durationMs<=0
        || proof.durationMs !== archive.durationMs || !proof.sha256 || proof.sha256 !== archive.sha256
        || proof.width !== archive.width || proof.height !== archive.height) throw new Error("成片实测音画记录与归档不一致，已保留当前版本");
    return {...proof,durationMs:proof.durationMs};
}

export function sequenceConcatMatches(task: RuntimeTask | null | undefined, storageKey: string, clips: readonly RenderClipInput[]) {
    if (!task || task.kind !== "video-concat" || task.status !== "succeeded" || task.params.layout !== "sequence"
        || (task.result?.media as { storageKey?: string } | undefined)?.storageKey !== storageKey) return false;
    const { videos, durations } = task.input;
    return Array.isArray(videos) && Array.isArray(durations) && videos.length === clips.length
        && durations.length === clips.length && clips.every((clip, i) => videos[i] === clip.storageKey && durations[i] === clip.duration);
}

/** Production edit's beforeCommit runs after persisting the next draft. Its
 * previous draft is the correct legacy fallback when the column is empty. */
export function episodeFinalMatches(db: Pick<BackendDatabase, "db">, episodeId: string, canvasId: string, previousKey: string, previousDraftKey: string) {
    const row = db.db.prepare("SELECT canvas_id, final_resource FROM drama_episodes WHERE id=?").get(episodeId);
    return row?.canvas_id === canvasId && (row.final_resource || previousDraftKey) === previousKey;
}

export function writeArchivedFinal(db: Pick<BackendDatabase, "db" | "getMediaFile" | "setEpisodeFinalResource">, episodeId: string, storageKey: string, taskId?: string) {
    const media = db.getMediaFile(storageKey);
    const file = media && statSync(media.filePath, { throwIfNoEntry: false });
    if (!file?.isFile() || !media?.mimeType.startsWith("video/") || file.size <= 0 || file.size !== media.bytes) throw new Error("成片未完整归档，已保留当前版本");
    db.setEpisodeFinalResource(episodeId, { storageKey, stale: false });
    recordTake(db, { episodeId, ownerId: "final:" + episodeId, kind: "final", storageKey, taskId });
}

/** Keep an ordered, versioned record of what was actually assembled, not what is currently selected. */
export function finalClipManifest(clips: readonly (RenderClipInput & {
    targetId: string; nodeId: string; segmentId: string; generationLogId: string;
})[]) {
    return { version: 1 as const, clips: clips.map(({ targetId, nodeId, segmentId, storageKey, duration, generationLogId }) =>
        ({ targetId, nodeId, segmentId, storageKey, duration, generationLogId })) };
}

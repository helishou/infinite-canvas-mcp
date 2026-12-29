import { closeSync, createReadStream, fstatSync, openSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
import { segmentExecutionTargets } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { commandFingerprint } from "../canvas/collaboration.js";
import { probeMedia } from "../engine-contract/media-tools.js";
import type { BackendDatabase } from "../db.js";
import { archivedDurationSeconds, clipDurationMatches, finalClipManifest, episodeFinalMatches, finalTechnicalProof, sequenceConcatMatches, writeArchivedFinal } from "./final-compose-guards.js";
import type { ProductionRecord, EpisodeProductionService } from "./production.js";

const id = z.string().min(1);
export const studioFinalComposeSchema = z.object({
    operationId: id, canvasId: id, storageKey: id, taskId: id.optional(),
    previousFinal: z.object({ storageKey: z.string(), at: z.string(), episodeStorageKey: z.string() }),
    clips: z.array(z.object({
        targetId: id, nodeId: id, segmentId: id, storageKey: id,
        duration: z.number().finite().nonnegative(), generationLogId: z.string(),
    })).min(1),
});

function changed(): never {
    throw Object.assign(new Error("合成期间分段、所选视频或成片已变更，已保留当前版本。请按当前分段重新合成。"), { code: "FINAL_COMPOSE_CHANGED" });
}

type ComposeInput = z.infer<typeof studioFinalComposeSchema>;

function validateManualSelection(db: BackendDatabase, episodeId: string, current: ProductionRecord, input: ComposeInput) {
    const prior = current.draft.director?.workflow.finalResource as { storageKey?: string; key?: string; at?: string } | undefined;
    if ((prior?.storageKey || "") !== input.previousFinal.storageKey || (prior?.at || "") !== input.previousFinal.at
        || !episodeFinalMatches(db, episodeId, input.canvasId, input.previousFinal.episodeStorageKey, prior?.storageKey || prior?.key || "")) changed();
    const project = db.getCanvasProject(input.canvasId);
    const segments = current.draft.director?.source.segments;
    if (!project || !Array.isArray(segments) || segments.length !== input.clips.length) changed();
    const targets = segmentExecutionTargets(project.nodes, { kind: "episode", id: episodeId });
    const groups = new Map(current.draft.clipGroups.map(group => [group.id, group]));
    const seen = new Set<string>();
    const selectedClips: Array<ComposeInput["clips"][number] & ReturnType<typeof takeSelectionEvidence>> = [];
    for (const [i, expected] of input.clips.entries()) {
        const live = targets.get(expected.targetId), group = groups.get(expected.targetId);
        if (seen.has(expected.targetId) || segments[i]?.id !== expected.targetId || !live) changed();
        // 合成切点现按实际生成时长（媒体实测）；旧客户端/旧任务可能仍传分镜计划秒数，两种口径都接受。
        const plannedDuration = Number(live.clip.duration) || 0;
        const actualDuration = archivedDurationSeconds(db.getMediaFile(String(live.clip.resultStorageKey || ""))?.durationMs);
        if (live.nodeId !== expected.nodeId || live.segmentId !== expected.segmentId
            || (group?.nodeId && group.segmentId && (group.nodeId !== live.nodeId || group.segmentId !== live.segmentId))
            || live.clip.resultStorageKey !== expected.storageKey || !clipDurationMatches(expected.duration, plannedDuration, actualDuration)
            || (selectedH3Take(live.clip)?.generationLogId || live.clip.generationLogId || "") !== expected.generationLogId) changed();
        const evidence = takeSelectionEvidence(selectedH3Take(live.clip));
        if (evidence.takeSha256 && (db.getMediaFile(expected.storageKey)?.sha256 !== evidence.takeSha256
            || !db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND version=? AND storage_key=? AND (sha256='' OR sha256=?)")
                .get(episodeId,expected.targetId,evidence.takeVersion ?? 0,expected.storageKey,evidence.takeSha256))) changed();
        selectedClips.push({...expected, ...evidence});
        seen.add(expected.targetId);
        // An old take without a retained log is valid if selected by this Clip.
        // A retained receipt explicitly belonging to a different owner is not valid.
        const log = expected.generationLogId ? db.getGenerationLog(expected.generationLogId) : null;
        if (log && (log.projectId !== input.canvasId || log.nodeId !== expected.nodeId || (log.segmentId && log.segmentId !== expected.segmentId) || log.status !== "success"
            || (log.outputs.length > 0 && !log.outputs.some(row => row.storageKey === expected.storageKey)))) changed();
    }
    if (input.clips.length === 1) {
        if (input.taskId || input.storageKey !== input.clips[0].storageKey) changed();
    } else if (!input.taskId || !sequenceConcatMatches(db.getTask(input.taskId), input.storageKey, input.clips)) changed();
    return selectedClips;
}

function unreadable(storageKey: string): never {
    throw Object.assign(new Error(`所选视频无法完整读取或核验媒体格式（${storageKey}），已保留当前成片。请恢复归档或更换为可播放的版本。`), { code: "FINAL_COMPOSE_ARCHIVE_INVALID" });
}

/** Save the actual archived file identity, not the input freshness flag. */
function archiveIdentity(db: BackendDatabase, key: string) {
    const media = db.getMediaFile(key);
    if (!media?.mimeType.startsWith("video/")) unreadable(key);
    let fd: number | undefined;
    try {
        fd = openSync(media.filePath, "r");
        const file = fstatSync(fd);
        if (!file.isFile() || file.size <= 0 || file.size !== media.bytes) unreadable(key);
        return { media, device: file.dev, inode: file.ino, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs };
    } catch { return unreadable(key); }
    finally { if (fd !== undefined) closeSync(fd); }
}

async function verifyArchive(db: BackendDatabase, key: string) {
    const identity = archiveIdentity(db, key);
    try {
        if (identity.media.sha256) {
            const digest = createHash("sha256");
            for await (const chunk of createReadStream(identity.media.filePath)) digest.update(chunk);
            if (digest.digest("hex") !== identity.media.sha256) unreadable(key);
        }
        // Legacy archives may lack a hash or any recorded video dimensions.
        // Probe the stored bytes without contacting the model or touching its tasks.
        const media = await probeMedia(identity.media.filePath);
        if (!media?.width || !media.height || !media.durationMs) unreadable(key);
    } catch { unreadable(key); }
    if (!isDeepStrictEqual(archiveIdentity(db, key), identity)) changed();
    return identity;
}

/** Manual composition assembles explicitly selected archived takes, while current
 * input/readiness remains a separate state for scheduled reuse. Never promote
 * a result if a selection, receipt, file or final changed while concatenating. */
export async function commitStudioFinal(service: EpisodeProductionService, episodeId: string, input: ComposeInput) {
    const db = service.storageDatabase();
    const operationId = "studio-final:" + input.operationId;
    const intent = commandFingerprint(input);
    if (service.operationReceipt(episodeId, operationId, intent)) return { storageKey: input.storageKey };
    const originalSelection = validateManualSelection(db, episodeId, service.get(episodeId), input);
    const archives = new Map<string, ReturnType<typeof archiveIdentity>>();
    const keys = [...new Set([...input.clips.map(clip => clip.storageKey), input.storageKey])];
    // No long-lived SQLite transaction or provider calls while inspecting files.
    for (let i = 0; i < keys.length; i += 4) {
        for (const [key, receipt] of await Promise.all(keys.slice(i, i + 4).map(async key => [key, await verifyArchive(db, key)] as const))) archives.set(key, receipt);
    }
    if (service.operationReceipt(episodeId, operationId, intent)) return { storageKey: input.storageKey };
    const current = service.get(episodeId);
    const selectedClips = validateManualSelection(db, episodeId, current, input);
    if (!isDeepStrictEqual(originalSelection, selectedClips)) changed();
    const proof = input.taskId ? finalTechnicalProof(db.getTask(input.taskId),db.getMediaFile(input.storageKey)) : undefined;
    const finalResource = { storageKey: input.storageKey, at: new Date().toISOString(), stale: false, clipManifest: finalClipManifest(selectedClips), ...(input.taskId ? { taskId: input.taskId } : {}), ...(proof ? {technicalVerification:proof,durationSec:proof.durationMs/1000} : {}) };
    await service.edit(episodeId, {
        operationId, orchestrationIntentHash: intent, expectedRevision: current.revision,
        ops: [{ type: "set_director_workflow", patch: { finalResource } }],
    }, undefined, false, (_next, previous) => {
        if (!isDeepStrictEqual(validateManualSelection(db, episodeId, previous, input), selectedClips)) changed();
        for (const [key, receipt] of archives) if (!isDeepStrictEqual(archiveIdentity(db, key), receipt)) changed();
        if (input.taskId && !isDeepStrictEqual(finalTechnicalProof(db.getTask(input.taskId),db.getMediaFile(input.storageKey)),proof)) changed();
        writeArchivedFinal(db, episodeId, input.storageKey, input.taskId);
    });
    return { storageKey: input.storageKey };
}

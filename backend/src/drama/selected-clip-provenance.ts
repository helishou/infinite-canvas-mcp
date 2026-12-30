import { statSync } from "node:fs";
import type { BackendDatabase } from "../db.js";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { findVerifiedInheritedClip } from "./clip-inheritance.js";

export type SelectedClipDb = Pick<BackendDatabase, "db" | "getGenerationLog" | "getMediaFile" | "getTask">;
export type InheritedClipEvidence = {
    sourceEpisodeId: string; sourceProjectId: string; sourceNodeId: string;
    sourceSegmentId: string; sourceTargetId: string; sourceVersion: number;
    sourceTaskId: string; sha256: string; operationId: string;
};
export type ClipProvenance = {
    state: "local_verified" | "inherited_verified" | "adopted_verified" | "recoverable" | "unverified" | "rejected";
    reason?: "missing_selection" | "ambiguous_selection" | "clip_active" | "archive_invalid" | "take_invalid"
        | "generation_log_missing" | "generation_log_invalid" | "inheritance_proof_required" | "inheritance_proof_invalid" | "legacy_archive";
    /** Composition eligibility is distinct from proof status and model input freshness. */
    eligible: boolean;
    inherited?: InheritedClipEvidence;
    takeVersion?: number;
    takeSha256?: string;
};

export function selectedClipProvenance(db: SelectedClipDb, input: {
    episodeId: string; projectId: string; targetId: string; nodeId: string; segmentId: string;
    clip: Record<string, any>;
}): ClipProvenance {
    const { episodeId, projectId, targetId, nodeId, segmentId, clip } = input;
    const rejected = (reason: ClipProvenance["reason"]): ClipProvenance => ({ state: "rejected", reason, eligible: false });
    const storageKey = typeof clip.resultStorageKey === "string" ? clip.resultStorageKey : "";
    if (!storageKey) return {state:"unverified",reason:"missing_selection",eligible:false};
    const take = selectedH3Take(clip);
    const matches = (Array.isArray(clip.results) ? clip.results : []).filter((row: Record<string, any>) =>
        row?.storageKey === storageKey && (!clip.generationLogId || row.generationLogId === clip.generationLogId));
    if (!take && (matches.length > 1 || clip.generationLogId && matches.length === 0 && clip.results?.length))
        return rejected("ambiguous_selection");
    if (clip.firstPassReady === true || ["loading", "queued", "running", "awaiting_confirmation"].includes(String(clip.status)))
        return rejected("clip_active");
    const media = db.getMediaFile(storageKey);
    try {
        const file = media && statSync(media.filePath, {throwIfNoEntry:false});
        if (!media?.mimeType.startsWith("video/") || !file?.isFile() || file.size <= 0 || file.size !== media.bytes)
            return rejected("archive_invalid");
    } catch { return rejected("archive_invalid"); }
    const evidence = takeSelectionEvidence(take);
    if (evidence.takeVersion && evidence.takeSha256) {
        if (selectedVideoArchiveDigest(media) !== evidence.takeSha256 || !db.db.prepare(
            "SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND version=? AND storage_key=? AND (sha256='' OR sha256=?)")
            .get(episodeId,targetId,evidence.takeVersion,storageKey,evidence.takeSha256)) return rejected("take_invalid");
        return { state: "adopted_verified", eligible: true, ...evidence };
    }
    const generationLogId = String(take?.generationLogId || clip.generationLogId || "");
    if (generationLogId) {
        const log = db.getGenerationLog(generationLogId);
        if (!log) return rejected("generation_log_missing");
        if (log.status !== "success" || !log.outputs?.some(row => row.storageKey === storageKey))
            return rejected("generation_log_invalid");
        const foreign = log.projectId !== projectId || log.nodeId !== nodeId || log.segmentId !== segmentId;
        if (foreign) {
            if (!log.projectId || !log.nodeId || !log.segmentId || !targetId) return rejected("generation_log_invalid");
            let proof;
            try { proof = findVerifiedInheritedClip(db, {episodeId,projectId,targetId,nodeId,segmentId,storageKey,generationLogId}); }
            catch { return rejected("inheritance_proof_invalid"); }
            if (!proof) {
                const invalidGrant = db.db.prepare("SELECT 1 FROM clip_media_inheritances WHERE destination_episode_id=? AND destination_project_id=? AND destination_node_id=? AND destination_segment_id=? AND destination_target_id=? AND storage_key=? AND generation_log_id=?")
                    .get(episodeId,projectId,nodeId,segmentId,targetId,storageKey,generationLogId);
                if (invalidGrant) return rejected("inheritance_proof_invalid");
                // A missing registration is actionable but never grants permission.
                // The recovery endpoint separately proves formal same-drama history.
                const sameDrama = db.db.prepare(
                    "SELECT 1 FROM drama_episodes origin JOIN drama_episodes dest ON origin.drama_id=dest.drama_id WHERE origin.canvas_id=? AND dest.id=? AND dest.canvas_id=? AND origin.id<>dest.id"
                ).get(log.projectId, episodeId, projectId);
                return sameDrama ? {state:"recoverable",reason:"inheritance_proof_required",eligible:false} : rejected("inheritance_proof_invalid");
            }
            if (selectedVideoArchiveDigest(media) !== proof.sha256) return rejected("archive_invalid");
            return {state:"inherited_verified",eligible:true,inherited:{
                sourceEpisodeId:proof.source_episode_id, sourceProjectId:proof.source_project_id, sourceNodeId:proof.source_node_id,
                sourceSegmentId:proof.source_segment_id, sourceTargetId:proof.source_target_id, sourceVersion:proof.source_version,
                sourceTaskId:proof.source_task_id,sha256:proof.sha256,operationId:proof.operation_id,
            }};
        }
        // Local logs preserve legacy hashless media without inventing a digest receipt.
        if (media.sha256 && selectedVideoArchiveDigest(media) !== media.sha256) return rejected("archive_invalid");
        const task = log.runtimeTaskId ? db.getTask(log.runtimeTaskId) : null;
        if (task) {
            const outputRows = [...task.outputs, ...(Array.isArray(task.result?.videos) ? task.result.videos : [])]
                .filter((row):row is Record<string,unknown> => Boolean(row && typeof row === "object"));
            const emitted = outputRows.filter(row=>row.storageKey===storageKey);
            const logged = log.outputs.filter(row=>row.storageKey===storageKey);
            if (task.kind !== "canvas-video" || task.status !== "succeeded" || task.projectId !== projectId
                || task.nodeId !== nodeId || task.segmentId !== segmentId || !emitted.length || logged.length!==1
                || [...emitted,...logged].some(row=>row.sha256 && row.sha256!==media.sha256)) return rejected("generation_log_invalid");
        }
        return media.sha256 && task ? {state:"local_verified",eligible:true} : {state:"unverified",reason:"legacy_archive",eligible:true};
    }
    // Newly imported H3 rows may carry a copied selection but cannot launder a
    // foreign generated artifact by merely omitting the receipt. Only allow an
    // exact retained local log or an explicitly adopted take for generated bytes.
    // Content-addressed identical bytes can have multiple valid producers; local
    // generation evidence still has to be selected rather than guessed.
    const loggedArchive = db.db.prepare(`SELECT 1 FROM generation_logs g, json_each(stored_json_text(g.outputs_json)) o
        WHERE g.status='success' AND json_extract(o.value,'$.storageKey')=? LIMIT 1`).get(storageKey);
    if (loggedArchive) return rejected("generation_log_missing");
    // Historical upload/archive selections without a retained generation receipt were
    // already supported. They remain playable, but are never presented as inherited.
    if (media.sha256 && selectedVideoArchiveDigest(media) !== media.sha256) return rejected("archive_invalid");
    return {state:"unverified",reason:"legacy_archive",eligible:true};
}

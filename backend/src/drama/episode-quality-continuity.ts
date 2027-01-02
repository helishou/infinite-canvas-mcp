import { createHash } from "node:crypto";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { segmentExecutionTargets } from "./segment-execution.js";
import { selectedClipProvenance } from "./selected-clip-provenance.js";
import type { EpisodeProductionService } from "./production.js";
import {canonicalProduction, type DirectorProduction} from "@basketikun/canvas-agent/drama/production-contract";

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value)
    ? value.filter((row): row is Row => !!row && typeof row === "object" && !Array.isArray(row)) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";
export type CutpointReviewedSide = {
    targetId: string; nodeId: string; segmentId: string; storageKey: string; generationLogId: string;
};
type MediaSide = CutpointReviewedSide & { sha256: string; durationMs: number; takeVersion?:number; takeSha256?:string };
type ClipForReview = {
    targetId: string; clipNumber: number; nodeId: string | null; segmentId: string | null;
    selectedVideo: { storageKey: string; sha256: string | null; durationMs: number | null; generationLogId: string | null; selectedGenerationLogId?:string|null; provenance?: {eligible:boolean;takeVersion?:number;takeSha256?:string} | null } | null;
};

function planFor(director: DirectorProduction, leftId: string, rightId: string) {
    const segments = rows(director.source.segments), shots = rows(director.source.shots);
    const a = segments.find(segment => segment.id === leftId), b = segments.find(segment => segment.id === rightId);
    const tailShot = Array.isArray(a?.shot_ids) ? a.shot_ids.at(-1) : undefined;
    const headShot = Array.isArray(b?.shot_ids) ? b.shot_ids[0] : undefined;
    const before = shots.find(shot => shot.id === tailShot), after = shots.find(shot => shot.id === headShot);
    const sceneA = str(before?.source_scene_id) || str(before?.scene_id), sceneB = str(after?.source_scene_id) || str(after?.scene_id);
    const edge = rows(director.boundaries).find(edge => edge.from === leftId && edge.to === rightId);
    return {
        before: before ?? null, after: after ?? null,
        transition: str(after?.transition), crossScene: Boolean(sceneA && sceneB && sceneA !== sceneB),
        boundary: edge ?? null,
    };
}
function boundaryBasis(director: DirectorProduction, left: MediaSide, right: MediaSide) {
    const { before, after, boundary } = planFor(director, left.targetId, right.targetId);
    // Bind the exact adjacent take bytes, local offsets and authored boundary intent.
    // An unrelated edit elsewhere does not invalidate a completed cutpoint review.
    return createHash("sha256").update(canonicalProduction([1, left, right, before, after, boundary])).digest("hex");
}
export function currentCutpointBasis(director: DirectorProduction, left: MediaSide, right: MediaSide) {
    return boundaryBasis(director, left, right);
}
function side(clip: ClipForReview | undefined): MediaSide | null {
    const video = clip?.selectedVideo;
    if (!clip?.nodeId || !clip.segmentId || !video?.storageKey || !video.sha256 || !video.durationMs || !Number.isFinite(video.durationMs) || video.provenance?.eligible === false) return null;
    return { targetId: clip.targetId, nodeId: clip.nodeId, segmentId: clip.segmentId, storageKey: video.storageKey,
        generationLogId: (video.selectedGenerationLogId !== undefined ? video.selectedGenerationLogId : video.generationLogId) || "", sha256: video.sha256, durationMs: video.durationMs,
        ...(video.provenance?.takeVersion ? {takeVersion:video.provenance.takeVersion,takeSha256:video.provenance.takeSha256}: {}) };
}
function reviewMatches(raw: unknown, live: MediaSide) {
    if (!raw || typeof raw !== "object") return false;
    const saved = raw as Row;
    return (["targetId","nodeId","segmentId","storageKey","generationLogId"] as const).every(key => saved[key] === live[key]);
}
export function buildEpisodeQualityContinuity(director: DirectorProduction, clips: readonly ClipForReview[]) {
    const byId = new Map(clips.map(clip => [clip.targetId, clip]));
    const formal = rows(director.source.segments);
    const reviews = director.workflow.finalCutpointReviews ?? [];
    return formal.slice(1).flatMap((segment, i) => {
        const leftTargetId = str(formal[i]?.id), rightTargetId = str(segment.id);
        if (!leftTargetId || !rightTargetId || !byId.has(leftTargetId) || !byId.has(rightTargetId)) return [];
        const l = byId.get(leftTargetId), r = byId.get(rightTargetId), left = side(l), right = side(r);
        const plan = planFor(director,leftTargetId,rightTargetId);
        const basis = left && right ? boundaryBasis(director,left,right) : null;
        const exactReview = left && right ? reviews.findLast(review => reviewMatches(review.left,left) && reviewMatches(review.right,right)) : undefined;
        const verified = basis && exactReview?.evidenceBasis === basis ? exactReview : undefined;
        const status = !basis ? "insufficient" : verified ? ({
            usable:"reviewed_usable", revise:"reviewed_revise", undecided:"reviewed_undecided",
        } as const)[verified.decision] : "not_checked";
        return [{
            leftTargetId,rightTargetId,leftClipNumber:l!.clipNumber,rightClipNumber:r!.clipNumber,
            status, basis, transition:plan.transition,crossScene:plan.crossScene,
            plannedBoundary:plan.boundary,
            // A planned cut/flashback/reverse shot is not a visual defect by itself.
            legacyReview: exactReview && !verified ? exactReview.decision : null,
            left: left ? {storageKey:left.storageKey,sha256:left.sha256,sampleTimesMs:[Math.max(0,Math.floor(left.durationMs)-500), Math.max(0,Math.floor(left.durationMs)-100)]} : null,
            right: right ? {storageKey:right.storageKey,sha256:right.sha256,sampleTimesMs:[0,Math.min(Math.max(0,Math.floor(right.durationMs)-1),500)]} : null,
        }];
    });
}

/** Cross-episode transitions use stable episode IDs and the actual adjacent formal
 * clips, not reused display numbers. This only plans observations; never asserts
 * a mismatch from intentional scene, time, or shot changes. */
export function readNextEpisodeQualityBoundary(service: EpisodeProductionService, episodeId: string, director: DirectorProduction, clips: readonly ClipForReview[]) {
    const db = service.storageDatabase(), owner = db.getDramaEpisode(episodeId);
    if (!owner) return null;
    const ordered = db.listDramaEpisodes(owner.dramaId);
    const i = ordered.findIndex(row => row.id === episodeId), next = i >= 0 ? ordered[i+1] : undefined;
    if (!next || !db.activeEpisodeIds(owner.dramaId).has(next.id)) return null;
    const lastId = str(rows(director.source.segments).at(-1)?.id);
    const leftClip = clips.find(clip => clip.targetId === lastId);
    if (!leftClip) return null;
    const left = side(leftClip);
    const base = { leftEpisodeId: episodeId, rightEpisodeId: next.id, leftTargetId:lastId, leftClipNumber:leftClip.clipNumber,
        rightTargetId:null as string|null, rightClipNumber:1, status:"insufficient" as "insufficient"|"not_checked",
        left: left ? {storageKey:left.storageKey,sha256:left.sha256,sampleTimesMs:[Math.max(0,Math.floor(left.durationMs)-500),Math.max(0,Math.floor(left.durationMs)-100)]}:null,
        right:null as {storageKey:string;sha256:string;sampleTimesMs:number[]}|null,
        transition:"", crossScene:false };
    try {
        const nextDirector=service.getForRead(next.id).draft.director;
        const first=rows(nextDirector?.source.segments)[0], firstId=str(first?.id);
        if (!nextDirector || !firstId || !next.canvasId) return base;
        base.rightTargetId=firstId;
        const rightShotId=Array.isArray(first.shot_ids)?first.shot_ids[0]:null;
        const leftSegment=rows(director.source.segments).at(-1);
        const leftShotId=Array.isArray(leftSegment?.shot_ids)?leftSegment.shot_ids.at(-1):null;
        const a=rows(director.source.shots).find(shot=>shot.id===leftShotId);
        const b=rows(nextDirector.source.shots).find(shot=>shot.id===rightShotId);
        base.transition=str(b?.transition);
        const aScene=str(a?.source_scene_id)||str(a?.scene_id),bScene=str(b?.source_scene_id)||str(b?.scene_id);
        base.crossScene=Boolean(aScene&&bScene&&aScene!==bScene);
        const target=segmentExecutionTargets(db.getCanvasProject(next.canvasId)?.nodes,service.ownerIdentity(next.id), {targetIds:new Set([firstId])}).get(firstId);
        const key=str(target?.clip.resultStorageKey);
        if (!target || !key) return base;
        const provenance=selectedClipProvenance(db,{episodeId:next.id,projectId:next.canvasId,targetId:firstId,nodeId:target.nodeId,segmentId:target.segmentId,clip:target.clip});
        if (!provenance.eligible) return base;
        const media=db.getMediaFile(key),sha256=media?.mimeType.startsWith("video/")?selectedVideoArchiveDigest(media):null;
        const duration=Number(media?.durationMs||0);
        if (!sha256 || !Number.isFinite(duration)||duration<=0) return base;
        base.right={storageKey:key,sha256,sampleTimesMs:[0,Math.min(500,Math.max(0,Math.floor(duration)-1))]};
        if (left) base.status="not_checked";
        return base;
    } catch { return base; }
}

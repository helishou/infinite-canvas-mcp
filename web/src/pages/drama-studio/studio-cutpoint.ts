import type { PreviewClip } from "./studio-final-preview";
import { studioRows, type StudioSource } from "./studio-utterance";

export type CutVideo = PreviewClip & { id: string; storageKey: string };
export function selectedCutVideo<T extends CutVideo & { selectedStorageKey?: string }>(clip: T | undefined) {
    return clip?.selectedStorageKey && clip.selectedStorageKey === clip.storageKey ? clip : undefined;
}
export type TailState = "matching_archive" | "different_source" | "different_frame" | "not_submitted" | "unverified";
export type CutEvidenceRow = {
    nodeId: string; segmentId: string; targetId?: string | null;
    video?: { actual?: { storageKey: string } | null; submitted?: { generationLogId: string;
        references: { usage: string | null; storageKey: string | null }[] } | null };
    tailContinuity?: { state: TailState; source: {nodeId: string; segmentId: string} | null; expected: {video: string | null}; outputVideo: string | null };
};

/** Zero claims about continuity from a canvas binding, an old take or a different pair. */
export function cutReceipt(row: CutEvidenceRow | null | undefined, left: CutVideo | undefined, right: CutVideo | undefined, targetId: string) {
    const video = row?.video, receipt = video?.submitted;
    if (!right || !row || row.targetId !== targetId || row.nodeId !== right.nodeId || row.segmentId !== right.id
        || video?.actual?.storageKey !== right.storageKey || !receipt?.generationLogId
        || (right.generationLogId && right.generationLogId !== receipt.generationLogId) || !Array.isArray(receipt.references))
        return { state: "unverified" as const, frames: [] as string[] };
    const refs = receipt.references.filter(ref => ref.usage === "continuity_reference");
    const frames = [...new Set(refs.map(ref => ref.storageKey).filter((key): key is string => !!key))];
    if (!refs.length) return { state: "not_submitted" as const, frames };
    const tail = row.tailContinuity;
    const exactPair = left && tail?.source && tail.outputVideo === right.storageKey && tail.source.nodeId === left.nodeId
        && tail.source.segmentId === left.id && tail.expected.video === left.storageKey;
    return { state: frames.length === 1 && refs.length === 1 && exactPair ? tail.state : "unverified" as const, frames };
}

/** Shot entering B determines the edit transition. It is independent of how the model was conditioned. */
export function cutPlan(source: StudioSource, boundaries: unknown, index: number) {
    const segments = studioRows(source.segments), shots = studioRows(source.shots);
    const prev = segments[index], next = segments[index + 1];
    const shotsFor = (id: string, ids: unknown) => Array.isArray(ids) && ids.length
        ? ids.map(key => shots.find(shot => shot.id === key)) : shots.filter(shot => shot.segment_id === id);
    const before = prev && shotsFor(prev.id, prev.shot_ids).at(-1), after = next && shotsFor(next.id, next.shot_ids)[0];
    const edge = prev && next && studioRows(boundaries).find(edge => edge.from === prev.id && edge.to === next.id);
    return { crossScene: Boolean(before?.scene_id && after?.scene_id && before.scene_id !== after.scene_id),
        transition: typeof after?.transition === "string" ? after.transition : "",
        mode: edge?.tailFrame ? "soft" : edge?.videoContinuation ? "video" : edge?.motionContext ? "motion" : edge ? "off" : "unknown" } as const;
}

import { exactH3TailFrameKey, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { isOwnedH3ExecutionNode, type SegmentExecutionOwner } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { BLACK_TAIL_REASON } from "../engine-contract/tail-frame.js";
import { mediaStorageKey, recordOf, type H3Segment } from "./h3-run-input.js";

export type H3FormalBoundary = { from: string; to: string; tailFrame: boolean; videoContinuation: boolean };
type ClipLocation = { nodeId: string; segmentId: string };
export type H3BoundaryIndex = Record<string, {
    source?: ClipLocation;
    sourceClipNumber?: number;
    sourceTargetId?: string;
    tailFrame: boolean;
    videoContinuation: boolean;
}>;
export const h3BoundaryKey = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);

/** Resolve formal Clip edges by owner target ID, not by H3 node adjacency or canvas order. */
export function indexH3Boundaries(project: Record<string, unknown>, edges: readonly H3FormalBoundary[], owner?: SegmentExecutionOwner): H3BoundaryIndex {
    const locations = new Map<string, ClipLocation[]>();
    for (const node of records(project.nodes)) {
        if (recordOf(node.metadata).productionArchiveLabel || (owner && !isOwnedH3ExecutionNode(node, owner))) continue;
        for (const segment of records(recordOf(node.metadata).segments)) {
            const target = String(recordOf(segment.productionClipProjection).targetId || "");
            if (!target || !node.id || !segment.id) continue;
            const values = locations.get(target) ?? [];
            values.push({ nodeId: String(node.id), segmentId: String(segment.id) });
            locations.set(target, values);
        }
    }
    const index: H3BoundaryIndex = {};
    for (const [offset, edge] of edges.entries()) {
        const sources = locations.get(edge.from);
        for (const destination of locations.get(edge.to) ?? []) {
            index[h3BoundaryKey(destination.nodeId, destination.segmentId)] = {
                sourceClipNumber: offset + 1, sourceTargetId: edge.from,
                source: sources?.length === 1 ? sources[0] : undefined,
                tailFrame: edge.tailFrame,
                videoContinuation: edge.videoContinuation,
            };
        }
    }
    return index;
}

function records(value: unknown) {
    return Array.isArray(value) ? value.map(recordOf) : [];
}

/** Previous frozen runs and unowned H3 clips retain their physical-neighbor contract. */
export function h3PreviousClip(project: Record<string, unknown>, nodeId: string, segmentId: string, local?: H3Segment) {
    const edge = (project.h3BoundaryIndex as H3BoundaryIndex | undefined)?.[h3BoundaryKey(nodeId, segmentId)];
    if (!edge) return { nodeId, sourceClipNumber: undefined, previous: withSourceUrl(local), sourceTargetId: undefined, formal: false as const };
    const source = edge.source;
    const sourceNode = source && records(project.nodes).find(node => node.id === source.nodeId);
    const clip = source && records(recordOf(sourceNode?.metadata).segments).find(item => item.id === source.segmentId);
    // Keep an enabled but unresolved dependency visible. Falling back to an unrelated
    // neighbor or treating it as disabled makes the UI lie and can feed the wrong take.
    const fallback = edge.tailFrame || edge.videoContinuation ? {} : undefined;
    return { nodeId: source?.nodeId ?? nodeId, formal: true as const, sourceClipNumber: edge.sourceClipNumber, sourceTargetId: edge.sourceTargetId,
        previous: (clip || fallback) ? { ...withSourceUrl(clip), tailFrameContinuation: edge.tailFrame, videoContinuation: edge.videoContinuation } as H3Segment : undefined };
}

/** The archive key is sufficient even when the presentation URL was not materialized. */
function withSourceUrl(clip?: H3Segment): H3Segment | undefined {
    return clip && !clip.result && clip.resultStorageKey ? { ...clip, result: `/media/${encodeURIComponent(clip.resultStorageKey)}` } : clip;
}

export function h3TailSourceTask(previous: H3Segment) {
    return previous.tailFrameContinuation === true && previous.parentTaskId && ["queued", "loading"].includes(String(previous.status))
        ? String(previous.parentTaskId) : undefined;
}

/** Explain one external dependency without searching history or using another Clip's take. */
/** Manual selection keeps an archived video visible without certifying it as a reusable input. */
export function unverifiedFormalHistoryTake(segment: Record<string, unknown>) {
    if (segment.cacheFingerprint) return false;
    const take = selectedH3Take(segment);
    return take?.source === "restore" && Boolean(take.productionSelection);
}

export function h3SourceMediaProblem(previous: H3Segment, archiveExists: (key: string) => boolean): string | undefined {
    if (!previous.id) return "未找到唯一的前置 Clip 绑定";
    if (previous.firstPassReady === true || previous.status === "awaiting_confirmation") return "上一段只有待确认的一采结果";
    // Only a predecessor still rendering in this run has to finish first. Everything
    // else is usable as long as its selected take is archived: an outdated take (the
    // prompt/params were edited afterwards), a take restored from an older version,
    // or one left over from a failed retry all keep real media bytes.
    if (["queued", "loading", "running"].includes(String(previous.status))) return "上一段本轮尚未成功收片";
    const key = previous.resultStorageKey || mediaStorageKey(String(previous.result || ""));
    if (key && !archiveExists(key)) return "上一段的选中视频归档不存在";
    if (!previous.result && !key) return "上一段尚无选中成片";
    // Quality is bound to the exact archived tail of the selected take. A
    // failed attempt or a stale anchor for another selected video proves nothing.
    if (previous.tailFrameContinuation === true && exactH3TailFrameKey(previous)
        && previous.tailFrameAnchor?.visualEvidence === "black") return BLACK_TAIL_REASON;
    // Staleness describes the source's editorial inputs, not the usability of
    // its explicitly selected archived output. Never relax missing media.
    if (previous.inputOutdated === true && !key) return "上一段的选中成片已过期且没有可核验的归档";
}

const FAILED_SOURCE_STATUSES = ["error", "failed", "cancelled"];

/** An available selected take can be used intentionally even if its original
 * input differs from today's edit. This does not mark the source current. */
export function h3SourceMediaWarning(previous: H3Segment, archiveExists: (key: string) => boolean): string | undefined {
    if (h3SourceMediaProblem(previous, archiveExists)) return undefined;
    if (previous.inputOutdated === true) return "上一段的选中成片已过期，本次仍使用该选中成片接续；建议核对画面连续性。";
    if (unverifiedFormalHistoryTake(previous)) return "上一段选中的是历史版本视频，本次仍使用该选中成片接续；建议核对画面连续性。";
    if (FAILED_SOURCE_STATUSES.includes(String(previous.status)))
        return "上一段上一次生成没有成功，本次仍使用它已有的选中成片接续；建议核对画面连续性。";
}

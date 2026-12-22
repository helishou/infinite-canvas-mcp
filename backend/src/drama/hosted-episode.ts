import { indexH3Boundaries, type H3FormalBoundary } from "../canvas/h3-boundary-source.js";
import { readSegmentVideoDependencies } from "./pipeline/video-dependencies.js";
import type { CanvasExecutionSnapshot } from "./canvas-inputs.js";
import type { FrozenHostedH3Clip } from "../canvas/hosted-h3.js";

export type HostedClip = {
    targetId: string;
    nodeId?: string;
    segmentId?: string;
    status: "queued" | "waiting" | "running" | "succeeded" | "blocked" | "cancelled";
    predecessorTargetId?: string;
    dependency?: "motion" | "tail";
    taskId?: string;
    childTaskId?: string;
    storageKey?: string;
    reason?: string;
    claimedAt?: number;
    uncertain?: boolean;
    retryable?: boolean;
    attempt?: number;
    history?: string[];
    targetMetadata?: FrozenHostedH3Clip["targetMetadata"][number];
    actualModel?: string;
    actualRequestSize?: { width: number; height: number; size: string };
    actualWidth?: number;
    actualHeight?: number;
};
export type RenderClip = {
    targetId: string;
    nodeId: string;
    segmentId: string;
    sourceTaskId: string;
    storageKey: string;
    nativeWidth: number;
    nativeHeight: number;
};
export type HostedComposition = {
    status: "composing" | "completed" | "failed";
    jobId: string;
    taskId?: string;
    storageKey?: string;
    error?: string;
};
export type ScheduleHostedRender = (
    episodeId: string,
    runId: string,
    clips: RenderClip[],
    format?: { width: number; height: number },
    retry?: boolean,
) => Promise<HostedComposition>;
export type HostedEpisode = {
    clips: HostedClip[];
    forceRegenerate: boolean;
    autoRender: boolean;
    cancelled?: boolean;
    prepared?: boolean;
    retryOperations?: Record<string, string>;
    composition?: HostedComposition;
    retryComposition?: boolean;
    videoSettings?: { model?: string; resolution?: "480p" | "720p" | "900p" | "1080p"; aspectRatio?: "16:9" | "9:16" };
};
export type HostedSnapshot = CanvasExecutionSnapshot & { hostedUnits?: Record<string, FrozenHostedH3Clip> };
export function hostedClipPlan(
    episodeId: string,
    ids: string[],
    snapshot: CanvasExecutionSnapshot,
    edges: readonly H3FormalBoundary[],
    opts: Pick<HostedEpisode, "forceRegenerate" | "autoRender" | "videoSettings">,
): HostedEpisode {
    const owner = { kind: "episode" as const, id: episodeId };
    const boundary = indexH3Boundaries(snapshot.project, edges, owner);
    snapshot.project.h3BoundaryIndex = boundary;
    const deps = readSegmentVideoDependencies(
        snapshot.project.nodes,
        owner,
        snapshot.defaults,
        () => false,
        undefined,
        boundary,
    );
    const clips: HostedClip[] = ids.map((targetId) => {
        const id = "segment:" + targetId,
            target = snapshot.targets.find((t) => t.id === id),
            blocked = snapshot.blockedTargets.find((t) => t.targetId === id);
        const dep = deps.get(targetId),
            formal = edges.find((e) => e.to === targetId && (e.tailFrame || e.videoContinuation));
        const prev = dep?.previousSegmentId || formal?.from;
        const reason =
            blocked?.message ||
            (!target?.segmentId || !deps.has(targetId)
                ? "找不到唯一的本集 H3 Clip"
                : prev && !ids.includes(prev)
                  ? "前序 Clip 不属于本轮范围"
                  : "");
        return {
            targetId,
            nodeId: target?.nodeId,
            segmentId: target?.segmentId,
            ...(prev
                ? { predecessorTargetId: prev, dependency: dep?.motionContext ? ("motion" as const) : ("tail" as const) }
                : {}),
            status: reason ? "blocked" : prev ? "waiting" : "queued",
            ...(reason ? { reason } : {}),
        };
    });
    const byId = new Map(clips.map((c) => [c.targetId, c]));
    for (const clip of clips) {
        let next: HostedClip | undefined = clip;
        const seen = new Set<string>();
        while (next?.predecessorTargetId) {
            if (seen.has(next.targetId)) {
                clip.status = "blocked";
                clip.reason = "本轮依赖存在循环";
                break;
            }
            seen.add(next.targetId);
            next = byId.get(next.predecessorTargetId);
        }
    }
    return { ...opts, clips };
}
/** A native latent chain is a single H3 task (not independent MP4 requests). */
export function hostedUnits(plan: HostedEpisode) {
    const units: HostedClip[][] = [],
        seen = new Set<string>();
    for (const first of plan.clips.filter((c) => c.dependency !== "motion")) {
        const unit: HostedClip[] = [];
        let c: HostedClip | undefined = first;
        while (c && !seen.has(c.targetId)) {
            unit.push(c);
            seen.add(c.targetId);
            const parent: string = c.targetId;
            c = plan.clips.find((n) => n.dependency === "motion" && n.predecessorTargetId === parent);
        }
        units.push(unit);
    }
    return units;
}

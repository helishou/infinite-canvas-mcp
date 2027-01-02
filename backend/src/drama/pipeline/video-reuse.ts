import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { h3PreviousClip } from "../../canvas/h3-boundary-source.js";
import { H3ClipInputs } from "../../canvas/h3-clip-inputs.js";
import { H3RunPlanner } from "../../canvas/h3-run-planner.js";
import { h3MotionContextEdge, recordOf, type H3RunInput, type H3Segment } from "../../canvas/h3-run-input.js";
import type { Stores } from "../../stores/types.js";
import { storyboardTargetKey } from "../storyboard-track.js";

export type VideoReuseCandidate = { targetId: string; nodeId: string; clipId: string };

/** A terminal scheduler row is history. Reconcile against the selected take in
 * the current derived project and the same effective inputs the H3 runner uses.
 * Traverse physical Clip order so a newly scheduled predecessor invalidates its
 * consumers, even when their current fingerprint still refers to the old take. */
export function reusableScheduledVideos(stores: Stores, projectId: string, candidates: VideoReuseCandidate[],
    params: Record<string, unknown>, unprovenArchives?: Set<string>): Set<string> {
    const eligible = new Map(candidates.map(item => [item.targetId, item]));
    const result = new Set<string>();
    const predecessorByTarget = new Map<string, string>();
    const planner = new H3RunPlanner(stores);
    const { project, stale, missingTiming } = planner.projectWithDerivedStoryboard(projectId);
    const staleIds = new Set([...stale, ...missingTiming]);
    if (!project) return result;
    const defaults = planner.clips.defaults();
    const clips = new H3ClipInputs(stores, { project, defaults });
    for (const node of project.nodes as Record<string, any>[]) {
        const metadata = recordOf(node.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        let groupHead = 0;
        for (const [index, clip] of segments.entries()) {
            const previous = segments[index - 1];
            const incoming = previous && h3MotionContextEdge(previous, clip, params, metadata, defaults).enabled;
            if (!incoming) groupHead = index;
            const targetId = String(recordOf(clip.productionClipProjection).targetId || "");
            const candidate = eligible.get(targetId);
            if (!candidate || candidate.nodeId !== node.id || candidate.clipId !== clip.id || staleIds.has(storyboardTargetKey(candidate.nodeId, candidate.clipId))
                || !clip.resultStorageKey || !clip.cacheFingerprint || clip.inputOutdated || clip.firstPassReady) continue;
            const boundary = h3PreviousClip(project, candidate.nodeId, candidate.clipId, previous).previous;
            if (incoming || boundary?.tailFrameContinuation || boundary?.videoContinuation) {
                const dependency = incoming ? previous : boundary;
                predecessorByTarget.set(targetId, String(recordOf(dependency?.productionClipProjection).targetId || ""));
            }
            const outgoing = index + 1 < segments.length && h3MotionContextEdge(clip, segments[index + 1], params, metadata, defaults).enabled;
            const continuation = incoming || outgoing ? { group: `${segments[groupHead].continuationGroupId || "h3-chain"}:${segments[groupHead].id}`, index: index - groupHead + 1 } : undefined;
            const plan = { nodeId: candidate.nodeId, segmentId: candidate.clipId, segmentIndex: index, continuation };
            const input = { projectId, params };
            try {
                const override = clips.continuationOverride(input, plan, params);
                const cache = clips.cacheState(input, plan, override, new Map());
                if (!cache.referenceArchivesMatch || !clips.selectedOutputMatches(clip, cache.matchingOutputFingerprint, true)) {
                    // Historical production observers changed technical receipt keys on every run.
                    // Without the original task we cannot distinguish that from a real input edit.
                    if (cache.unprovenArchiveMismatch && clips.selectedOutputMatches(clip, String(clip.cacheFingerprint), true)) {
                        unprovenArchives?.add(targetId);
                    }
                    continue;
                }
                if (continuation) {
                    // A latent edge is tied to an actual execution, not just matching prompt strings.
                    const take = selectedH3Take(clip);
                    const child = typeof take?.taskId === "string" ? stores.tasks.get(take.taskId) : undefined;
                    if (child?.status !== "succeeded" || !child.parentTaskId || child.projectId !== projectId
                        || child.nodeId !== plan.nodeId || child.segmentId !== plan.segmentId) { unprovenArchives?.add(targetId); continue; }
                    const parent = stores.tasks.get(child.parentTaskId);
                    const frozen = (parent?.input as H3RunInput | undefined)?.runPlan;
                    const executed = frozen?.plans.find(item => item.nodeId === plan.nodeId && item.segmentId === clip.id);
                    if (executed?.continuation?.group !== continuation.group || executed.continuation.index !== continuation.index) { unprovenArchives?.add(targetId); continue; }
                    if (incoming) {
                        const predecessor = selectedH3Take(previous);
                        const seed = frozen?.resumeSeed;
                        const inRun = predecessor?.taskId && stores.tasks.events(parent!.id).some(event =>
                            event.type === "clip_completed" && event.payload.nodeId === node.id && event.payload.segmentId === previous.id
                            && event.payload.childTaskId === predecessor.taskId && recordOf(event.payload.output).storageKey === previous.resultStorageKey);
                        if (!inRun && !(seed && seed.sourceChildTaskId === predecessor?.taskId && seed.sourceStorageKey === previous.resultStorageKey
                            && seed.previousIndex + 1 === continuation.index && seed.sourceSegmentId === previous.id)) { unprovenArchives?.add(targetId); continue; }
                    }
                }
                result.add(targetId);
            } catch { /* Missing or unresolvable evidence must go back through H3 preflight. */ }
        }
    }
    // Canvas node order is unrelated to episode order. Reuse only if all selected
    // dependencies can reuse their own exact results, regardless of traversal order.
    const dependents = new Map<string, string[]>();
    const invalidate: string[] = [];
    for (const [target, previous] of predecessorByTarget) {
        if (!result.has(previous)) invalidate.push(target);
        else dependents.set(previous, [...(dependents.get(previous) ?? []), target]);
    }
    for (let i = 0; i < invalidate.length; i++) {
        const target = invalidate[i];
        if (result.delete(target)) invalidate.push(...(dependents.get(target) ?? []));
    }
    return result;
}

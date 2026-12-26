import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { h3PreviousClip } from "../../canvas/h3-boundary-source.js";
import { H3RunPlanner } from "../../canvas/h3-run-planner.js";
import { CanvasEngineClient } from "../../canvas/engine-client.js";
import { effectiveH3Runtime, h3Defaults, h3MotionContextEdge, recordOf, type H3Segment } from "../../canvas/h3-run-input.js";
import { resolveVideoEngineTarget, type WorkflowRevisionPin, type WorkflowRevisionPins } from "../../canvas/workflow-revision-pin.js";
import type { Stores } from "../../stores/types.js";
import { reusableScheduledVideos, type VideoReuseCandidate } from "./video-reuse.js";

export type ScheduledVideoDecisions = {
    reusable: ReadonlySet<string>;
    legacy: ReadonlySet<string>;
    held: ReadonlySet<string>;
    rerunPins: ReadonlyMap<string, WorkflowRevisionPins>;
};

/** Check the exact selected child and current route. A lookup is a read, never dry_run.
 * Unknown and demonstrably different are separate outcomes: only the latter can spend. */
export async function verifyScheduledVideoReuse(stores: Stores, projectId: string, candidates: VideoReuseCandidate[],
    params: Record<string, unknown>): Promise<ScheduledVideoDecisions> {
    const project = new H3RunPlanner(stores).projectWithDerivedStoryboard(projectId).project;
    const held = new Set<string>();
    const reusable = reusableScheduledVideos(stores, projectId, candidates, params, held);
    const initialHits = new Set(reusable);
    const legacy = new Set<string>(), changed = new Set<string>();
    const rerunPins = new Map<string, WorkflowRevisionPins>();
    const result = { reusable, legacy, held, rerunPins };
    if (!project) return result;
    const ai = stores.settings.get("ai.config"), defaults = h3Defaults(stores.settings);
    const selected = new Map(candidates.map(c => [c.targetId, c]));
    const lookups = new Map<string, Promise<string | null>>();
    const pins = new Map<string, WorkflowRevisionPin>();
    const nodes = project.nodes as Record<string, any>[];
    for (const node of nodes) {
        const meta = recordOf(node.metadata);
        const clips = Array.isArray(meta.segments) ? meta.segments as H3Segment[] : [];
        for (const clip of clips) {
            const id = String(recordOf(clip.productionClipProjection).targetId || "");
            const c = selected.get(id);
            if (!c || c.nodeId !== node.id || c.clipId !== clip.id || !clip.resultStorageKey || clip.inputOutdated || clip.firstPassReady) continue;
            // A changed prompt/size/reference already has its ordinary cache miss; only
            // revision provenance itself may turn a candidate hit into a paid rerun.
            // Missing local fingerprints on archived footage are never proof for a paid rerun.
            if (typeof clip.cacheFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(clip.cacheFingerprint)) { held.add(id); continue; }
            if (!reusable.has(id)) continue;
            const model = String(effectiveH3Runtime(clip, params, meta, defaults, true).params.selectedVideoModel || "");
            const engine = resolveVideoEngineTarget(ai, model);
            const take = selectedH3Take(clip);
            const child = typeof take?.taskId === "string" ? stores.tasks.get(take.taskId) : undefined;
            const event = child && stores.tasks.events(child.id).findLast(e => e.type === "engine_submitted");
            if (!engine) {
                if (event || child?.executor === "engine") held.add(id); // old engine removed or moved to a different executor
                else legacy.add(id); // Direct routes have only the local input proof.
                continue;
            }
            const binding = recordOf(recordOf(child?.input.params).canvasBinding);
            const scope = (actual: unknown, bound: unknown, wanted: string) =>
                (actual === wanted || bound === wanted) && (!actual || actual === wanted) && (!bound || bound === wanted);
            const exact = child?.kind === "canvas-video" && child.status === "succeeded" && child.input.model === model
                && scope(child.projectId, binding.projectId, projectId) && scope(child.nodeId, binding.nodeId, c.nodeId)
                && scope(child.segmentId, binding.segmentId, c.clipId) && (!take?.generationLogId || binding.generationLogId === take.generationLogId) && Array.isArray(child.result?.media)
                && child.result.media.some(m => recordOf(m).storageKey === clip.resultStorageKey)
                && event?.payload.model === model && event.payload.baseUrl === engine.baseUrl
                && typeof event.payload.engineTaskId === "string" && Boolean(event.payload.engineTaskId.trim());
            const recorded = exact && typeof event?.payload.workflowRevision === "string" ? event.payload.workflowRevision : null;
            const key = JSON.stringify([engine.channelId, engine.baseUrl, engine.model]);
            let probe = lookups.get(key);
            if (!probe) {
                // dispatchVideoViaEngine sends references inside named fields. Its actual
                // /v1/videos body has no top-level images or multipart uploads (route count 0).
                probe = new CanvasEngineClient(engine.baseUrl, engine.token, 5_000).modelInfo(engine.model, { referenceCount: 0 })
                    .then(info => info.workflowRevision ?? null);
                lookups.set(key, probe);
            }
            let current: string | null;
            try { current = await probe; } catch { held.add(id); continue; }
            if (!current) {
                if (event && Object.hasOwn(event.payload, "workflowRevision")) held.add(id);
                else legacy.add(id); // explicitly unverified public API/legacy model; preserve matching archived output
                continue;
            }
            if (!recorded || !/^v1:[a-f0-9]{64}$/.test(recorded)) { held.add(id); continue; }
            pins.set(id, { model, baseUrl: engine.baseUrl, revision: current });
            if (recorded !== current) changed.add(id);
        }
    }
    // A changed latent group must run from its head. A tail/image consumer
    // of any changed predecessor also cannot re-use yesterday's video.
    const nodeEntries = nodes.filter(node => !recordOf(node.metadata).productionArchiveLabel).map(node => {
        const meta = recordOf(node.metadata);
        const clips = Array.isArray(meta.segments) ? meta.segments as H3Segment[] : [];
        return clips.map((clip, i) => {
            const previous = h3PreviousClip(project, node.id, String(clip.id), clips[i - 1]).previous;
            const requiresPrevious = Boolean(previous?.tailFrameContinuation || previous?.videoContinuation);
            return {
                id: String(recordOf(clip.productionClipProjection).targetId || ""), clipId: String(clip.id || ""),
                archived: Boolean(clip.resultStorageKey), requiresPrevious,
                previousTargetId: requiresPrevious ? String(recordOf(previous?.productionClipProjection).targetId || "") : "",
                latentToNext: i + 1 < clips.length && h3MotionContextEdge(clip, clips[i + 1], params, meta, defaults).enabled,
            };
        });
    });
    propagateWorkflowGraph(nodeEntries, changed, held, pins, rerunPins);
    for (const key of [...held, ...changed]) { reusable.delete(key); legacy.delete(key); }
    for (const key of legacy) reusable.delete(key);
    // Don't skip or revive based on a canvas/config that changed during async discovery.
    if (lookups.size && (stores.projects.get(projectId)?.revision !== project.revision
        || JSON.stringify(stores.settings.get("ai.config")) !== JSON.stringify(ai)
        || JSON.stringify(h3Defaults(stores.settings)) !== JSON.stringify(defaults)
        || !sameIds(initialHits, reusableScheduledVideos(stores, projectId, candidates, params)))) {
        throw new Error("VIDEO_REUSE_INPUT_CHANGED: 核验期间画布或模型设置已更新，请重新检查，未派发");
    }
    return result;
}

function sameIds(a: Set<string>, b: Set<string>) { return a.size === b.size && [...a].every(id => b.has(id)); }

type WorkflowClip = { id: string; clipId: string; archived: boolean; requiresPrevious: boolean; latentToNext: boolean; previousTargetId?: string };

/** Formal boundaries can point to a different H3 node, in any canvas order.
 * Each pass grows monotone sets; latent groups remain local to their node. */
export function propagateWorkflowGraph(nodes: WorkflowClip[][], changed: Set<string>, held: Set<string>,
    pins: ReadonlyMap<string, WorkflowRevisionPin>, rerunPins: Map<string, WorkflowRevisionPins>) {
    let size: number;
    do {
        size = changed.size + held.size;
        for (const clips of nodes) propagateWorkflowChanges(clips, changed, held, pins, rerunPins);
    } while (changed.size + held.size !== size);
    for (const id of held) rerunPins.delete(id);
}

/** A revision-triggered rerun of a latent group is all or nothing. An archived
 * downstream take with no enforceable current pin must never be silently reused
 * or charged for. A genuinely new standalone Clip can keep its normal workflow. */
export function propagateWorkflowChanges(
    clips: WorkflowClip[],
    changed: Set<string>, held: Set<string>, pins: ReadonlyMap<string, WorkflowRevisionPin>, rerunPins: Map<string, WorkflowRevisionPins>,
) {
    for (let i = 0; i < clips.length;) {
        const head = i;
        while (i + 1 < clips.length && clips[i].latentToNext) i++;
        const group = clips.slice(head, ++i);
        const previous = group.flatMap((c, offset) => {
            const id = c.previousTargetId ?? (!offset && head && c.requiresPrevious ? clips[head - 1].id : "");
            return id && !group.some(member => member.id === id) ? [id] : [];
        });
        if (previous.some(id => held.has(id)) || group.some(c => held.has(c.id))) {
            for (const c of group) if (c.id) held.add(c.id);
        }
        if (previous.some(id => changed.has(id))) changed.add(group[0].id);
        if (!group.some(c => changed.has(c.id))) continue;
        const missingPin = group.some(c => !pins.has(c.id) || held.has(c.id));
        if (missingPin && (group.length > 1 || group[0].archived)) {
            for (const c of group) { if (c.id) { held.add(c.id); changed.add(c.id); } }
            continue;
        }
        const members = Object.fromEntries(group.flatMap(c => pins.has(c.id) ? [[c.clipId, pins.get(c.id)!]] : []));
        for (const c of group) {
            changed.add(c.id);
            const pin = pins.get(c.id);
            if (pin) rerunPins.set(c.id, c === group[0] ? members : { [c.clipId]: pin });
        }
    }
}

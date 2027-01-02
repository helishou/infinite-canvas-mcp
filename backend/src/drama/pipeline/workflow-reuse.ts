import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { h3PreviousClip } from "../../canvas/h3-boundary-source.js";
import { modelOptionName } from "../../canvas/model-workflow.js";
import { H3RunPlanner } from "../../canvas/h3-run-planner.js";
import { CanvasEngineClient, EngineRequestError } from "../../canvas/engine-client.js";
import { effectiveH3Runtime, h3Defaults, h3MotionContextEdge, recordOf, type H3Segment } from "../../canvas/h3-run-input.js";
import { resolveVideoEngineTarget, type WorkflowRevisionPin, type WorkflowRevisionPins } from "../../canvas/workflow-revision-pin.js";
import type { Stores } from "../../stores/types.js";
import { reusableScheduledVideos, type VideoReuseCandidate } from "./video-reuse.js";

/** Exact no-submit settlement proof. Kept internal; never serialize the callback. */
export type VerifiedSelectedVideo = {
    targetId: string; projectId: string; nodeId: string; clipId: string; taskId: string; storageKey: string;
    version: "fixed" | "dynamic"; stillSelected: () => boolean;
};
export type ScheduledVideoDecisions = {
    reusable: ReadonlySet<string>;
    legacy: ReadonlySet<string>;
    held: ReadonlySet<string>;
    rerunPins: ReadonlyMap<string, WorkflowRevisionPins>;
    verifiedReceipts?: ReadonlyMap<string, VerifiedSelectedVideo>;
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
    const verifiedReceipts = new Map<string, VerifiedSelectedVideo>();
    const result = { reusable, legacy, held, rerunPins, verifiedReceipts };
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
            const events = child ? stores.tasks.events(child.id) : [];
            const event = events.findLast(e => e.type === "engine_submitted");
            // The accepted event may be legacy or incomplete. A stored request/pin
            // is also evidence that the original submission required a fixed revision.
            const requestedFixedRevision = Boolean(child?.input.workflowRevisionPin)
                || events.some(e => (e.type === "engine_video_request" || e.type === "engine_submitted")
                    && (Object.hasOwn(e.payload, "workflowRevision") || Object.hasOwn(e.payload, "expectedWorkflowRevision")));
            if (!engine) {
                if (event || child?.executor === "engine") held.add(id); // old engine removed or moved to a different executor
                else legacy.add(id); // Direct routes have only the local input proof.
                continue;
            }
            const binding = recordOf(recordOf(child?.input.params).canvasBinding);
            const scope = (actual: unknown, bound: unknown, wanted: string) =>
                (actual === wanted || bound === wanted) && (!actual || actual === wanted) && (!bound || bound === wanted);
            const exactChild = child?.kind === "canvas-video" && child.status === "succeeded" && child.input.model === model
                && scope(child.projectId, binding.projectId, projectId) && scope(child.nodeId, binding.nodeId, c.nodeId)
                && scope(child.segmentId, binding.segmentId, c.clipId) && (!take?.generationLogId || binding.generationLogId === take.generationLogId) && Array.isArray(child.result?.media)
                && child.result.media.some(m => recordOf(m).storageKey === clip.resultStorageKey);
            // The canvas model name is an alias, not the actual gateway model.
            // Only a request tied to this exact acceptance can establish the old
            // mapping. For old direct names, retain the established legacy path;
            // a remapped alias without such proof must remain unverified.
            const requestEvents = events.filter(e => e.type === "engine_video_request");
            const matchingRequests = typeof event?.payload.requestId === "string"
                ? requestEvents.filter(e => e.payload.requestId === event.payload.requestId) : [];
            const request = matchingRequests.length === 1 ? matchingRequests[0].payload : undefined;
            const acceptedEngineModel = event?.payload.engineModel;
            const explicitModel = typeof acceptedEngineModel === "string" ? acceptedEngineModel : undefined;
            const requestModel = typeof request?.model === "string" ? request.model : undefined;
            const mappedModel = explicitModel ?? requestModel;
            const mappingInvalid = matchingRequests.length > 1
                || (typeof event?.payload.requestId === "string" && requestEvents.length > 0 && matchingRequests.length !== 1)
                || (acceptedEngineModel !== undefined && (typeof acceptedEngineModel !== "string" || !acceptedEngineModel.trim()))
                || (request && !requestModel)
                || (request && (request.canvasModel !== model || request.baseUrl !== engine.baseUrl || request.channelId !== engine.channelId))
                || (event?.payload.channelId !== undefined && event.payload.channelId !== engine.channelId)
                || (explicitModel !== undefined && requestModel !== undefined && explicitModel !== requestModel)
                || (mappedModel !== undefined ? mappedModel !== engine.model : engine.model !== modelOptionName(model));
            if (mappingInvalid) { held.add(id); continue; }
            const exact = Boolean(exactChild && !mappingInvalid && event?.payload.model === model && event.payload.baseUrl === engine.baseUrl
                && typeof event.payload.engineTaskId === "string" && Boolean(event.payload.engineTaskId.trim()));
            const recordReceipt = (version: "fixed" | "dynamic") => {
                if (!exact || !child || !clip.resultStorageKey || typeof take?.taskId !== "string") return;
                const storageKey = clip.resultStorageKey;
                const taskId = child.id;
                const eventSnapshot = JSON.stringify(event);
                const requestSnapshot = JSON.stringify(requestEvents);
                verifiedReceipts.set(id, { targetId: id, projectId, nodeId: c.nodeId, clipId: c.clipId, taskId, storageKey, version,
                    stillSelected: () => {
                        // Revalidate after the awaited engine query and under the
                        // scheduler's write transaction, before altering its row.
                        const live = stores.projects.get(projectId);
                        if (live?.revision !== project.revision || JSON.stringify(stores.settings.get("ai.config")) !== JSON.stringify(ai)
                            || JSON.stringify(h3Defaults(stores.settings)) !== JSON.stringify(defaults)) return false;
                        const latest = stores.tasks.get(taskId);
                        if (!latest || latest.status !== "succeeded" || JSON.stringify(latest) !== JSON.stringify(child)) return false;
                        const latestEvents = stores.tasks.events(taskId);
                        if (JSON.stringify(latestEvents.findLast(e=>e.type==="engine_submitted")) !== eventSnapshot
                            || JSON.stringify(latestEvents.filter(e=>e.type==="engine_video_request")) !== requestSnapshot) return false;
                        return reusableScheduledVideos(stores, projectId, candidates, params).has(id);
                    },
                });
            };
            const recorded = exact && typeof event?.payload.workflowRevision === "string" ? event.payload.workflowRevision : null;
            const expected = typeof event?.payload.expectedWorkflowRevision === "string" ? event.payload.expectedWorkflowRevision : undefined;
            const requestRevision = typeof request?.workflowRevision === "string" ? request.workflowRevision : undefined;
            const childPin = child?.input.workflowRevisionPin as WorkflowRevisionPin | undefined;
            // A missing or contradictory pinned acceptance is not proof for reuse or a paid rerun.
            if (event && ((expected !== undefined && expected !== recorded) || (requestRevision !== undefined && requestRevision !== recorded)
                || (childPin && (childPin.revision !== recorded || childPin.model !== model || childPin.baseUrl !== engine.baseUrl
                    || (childPin.engineModel ?? modelOptionName(childPin.model)) !== engine.model)))) { held.add(id); continue; }
            const requestInput = child?.input ?? {};
            const count = ["references","videoReferences","audioReferences"].reduce((sum,key)=>sum+(Array.isArray(requestInput[key]) ? requestInput[key].length : 0),0);
            const key = JSON.stringify([engine.channelId, engine.baseUrl, engine.model, count]);
            let probe = lookups.get(key);
            if (!probe) {
                // The accepted child owns its input count, including named fields.
                probe = new CanvasEngineClient(engine.baseUrl, engine.token, 5_000).modelInfo(engine.model, { referenceCount: count })
                    .then(info => info.workflowRevision ?? null);
                lookups.set(key, probe);
            }
            let current: string | null;
            try { current = await probe; } catch (error) {
                // 动态路由只在实际提交时选工作流。仅当原记录也未固定版本、任务与媒体完整匹配时，
                // 沿用无版本模型的输入核验路径；断网、未知冲突和旧固定版本仍须保留待核对。
                if (error instanceof EngineRequestError && error.status === 409
                    && error.code === "workflow_revision_unavailable" && !error.hasTaskRef && !requestedFixedRevision && error.workflowRevision === undefined
                    && exact && event && !Object.hasOwn(event.payload, "workflowRevision")
                    && !Object.hasOwn(event.payload, "expectedWorkflowRevision")) {
                    legacy.add(id); recordReceipt("dynamic");
                } else held.add(id);
                continue;
            }
            if (!current) {
                if (requestedFixedRevision) held.add(id);
                else { legacy.add(id); recordReceipt("dynamic"); } // exact receipts can settle historical no-submit rows
                continue;
            }
            if (!recorded || !/^v1:[a-f0-9]{64}$/.test(recorded)) { held.add(id); continue; }
            pins.set(id, { model, baseUrl: engine.baseUrl, engineModel: engine.model, revision: current });
            if (recorded !== current) changed.add(id);
            else recordReceipt("fixed");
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
    for (const key of [...held, ...changed]) { reusable.delete(key); legacy.delete(key); verifiedReceipts.delete(key); }
    for (const key of legacy) reusable.delete(key);
    // A legacy/direct predecessor without its own exact receipt cannot prove a
    // historical successor suitable for no-submit settlement. Apply only to the
    // extra settlement proof; existing normal scheduling decisions stay intact.
    let proofCount: number;
    do {
        proofCount = verifiedReceipts.size;
        for (const clips of nodeEntries) {
            for (const [index, clip] of clips.entries()) {
                if (!verifiedReceipts.has(clip.id)) continue;
                const prior = index > 0 && clips[index-1].latentToNext ? clips[index-1].id
                    : clip.requiresPrevious ? clip.previousTargetId : undefined;
                if (prior !== undefined && !verifiedReceipts.has(prior)) verifiedReceipts.delete(clip.id);
            }
        }
    } while (verifiedReceipts.size !== proofCount);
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

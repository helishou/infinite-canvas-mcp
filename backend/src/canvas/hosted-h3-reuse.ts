import { existsSync } from "node:fs";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import type { Stores } from "../stores/types.js";
import { recordOf, type H3Plan, type H3RunInput, type H3Segment } from "./h3-run-input.js";

export type HostedReuseProof = { childTaskId: string; generationLogId: string; parentTaskId: string; storageKey: string; sha256: string };
/** Strict opt-in: only a successful, measured, selected, traceable hosted take. Legacy cache equality alone isn't a receipt. */
export function hostedReuseProof(stores: Stores, projectId: string, p: H3Plan, clip: H3Segment, outputFingerprint: string): HostedReuseProof | undefined {
    if (!p.hostedInputFingerprint || !p.hostedOutput || !outputFingerprint || clip.cacheFingerprint !== outputFingerprint ||
        clip.inputOutdated || clip.firstPassReady || p.continuation || clip.status !== "success") return;
    const take = selectedH3Take(clip);
    const storageKey = String(take?.storageKey || ""), childTaskId = String(take?.taskId || ""), generationLogId = String(take?.generationLogId || "");
    if (!storageKey || !childTaskId || !generationLogId || clip.resultStorageKey !== storageKey) return;
    const file = stores.media.meta(storageKey);
    if (!file?.sha256 || !existsSync(file.filePath) || `${file.width}x${file.height}` !== p.hostedOutput.size) return;
    const log = stores.logs.get(generationLogId), child = stores.tasks.get(childTaskId);
    if (log?.status !== "success" || log.runtimeTaskId !== childTaskId || log.nodeId !== p.nodeId || log.segmentId !== p.segmentId || log.projectId !== projectId
        || !log.outputs?.some(out => out.storageKey === storageKey) || child?.kind !== "canvas-video" || child.status !== "succeeded"
        || !Array.isArray(child.result?.media) || !child.result.media.some(row => recordOf(row).storageKey === storageKey)) return;
    const binding = recordOf(child.params.canvasBinding);
    if (binding.projectId !== projectId || binding.nodeId !== p.nodeId || binding.segmentId !== p.segmentId || binding.generationLogId !== generationLogId) return;
    const parentTaskId = String(child.params.parentTaskId || ""), parent = stores.tasks.get(parentTaskId);
    const original = parent?.input as H3RunInput | undefined;
    const originalPlan = original?.runPlan?.plans.find(row=>row.nodeId===p.nodeId && row.segmentId===p.segmentId);
    if (parent?.status !== "succeeded" || parent.kind !== "canvas-h3-run" || original?.projectId !== projectId || !original.hostedPlanHash ||
        originalPlan?.hostedInputFingerprint !== p.hostedInputFingerprint) return;
    const done = stores.tasks.events(parentTaskId).filter(e=>e.type==="clip_completed" && e.payload.nodeId===p.nodeId && e.payload.segmentId===p.segmentId);
    if (done.length!==1 || done[0].payload.childTaskId!==childTaskId || recordOf(done[0].payload.output).storageKey!==storageKey ||
        done[0].payload.fingerprint!==outputFingerprint) return;
    const pin = original.expectedWorkflowRevisions?.[p.segmentId];
    const events = stores.tasks.events(childTaskId);
    const accepted = events.filter(e=>e.type==="engine_submitted" && e.payload.workflowRevision===pin?.revision);
    if (accepted.length!==1 || !accepted[0].payload.requestId || !accepted[0].payload.engineTaskId || !pin) return;
    const requests = events.filter(e=>e.type==="engine_video_request" && e.payload.requestId===accepted[0].payload.requestId);
    if(requests.length!==1 || requests[0].payload.canvasModel!==pin.model || requests[0].payload.model!==pin.engineModel ||
        requests[0].payload.workflowRevision!==pin.revision || requests[0].payload.baseUrl!==pin.baseUrl ||
        recordOf(requests[0].payload.effectiveSize).size!==p.hostedOutput.size) return;
    return { childTaskId,generationLogId,parentTaskId,storageKey,sha256:file.sha256 };
}

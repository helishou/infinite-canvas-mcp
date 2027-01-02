import { createHash } from "node:crypto";
import type { RuntimeTask } from "../db.js";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import type { Stores } from "../stores/types.js";
import { h3PreviousClip } from "./h3-boundary-source.js";
import { type H3Plan, type H3RunInput, extractParams } from "./h3-run-input.js";
import type { H3RunPlanner } from "./h3-run-planner.js";
import { CanvasEngineClient } from "./engine-client.js";
import { resolveVideoEngineTarget } from "./workflow-revision-pin.js";

export type EngineBatchBinding = { id:string; key:string };
export type EngineBatchManifest = {id:string;queuePolicy?:"exclusive";segments:{key:string;label:string;model:string;dependsOn?:string;externalDependency?:{key:string;kind:"tail_frame"|"video"|"motion_context";label:string}}[]};
export type EngineBatchReport = { key:string; state:"waiting"|"blocked"|"reused"|"written_back"|"selection_skipped"|"failed"|"cancelled"|"reconciling"|"awaiting_confirmation"; error?:string };
export const batchSegmentKey=(nodeId:string,segmentId:string)=>createHash("sha256").update(JSON.stringify([nodeId,segmentId])).digest("hex");
const depKey=(nodeId: string|undefined,segmentId: string|undefined,fallback: string)=>nodeId&&segmentId
    ?batchSegmentKey(nodeId,segmentId):batchSegmentKey("unresolved",fallback);

/** Manifest is observability only; the existing H3 runner remains authoritative
 * for dependency readiness, admission, retry, and exact selected-media writeback. */
export async function registerEngineBatch(stores:Stores, planner:H3RunPlanner, task:RuntimeTask, input:H3RunInput, plans:H3Plan[]) {
    const bindings=new Map<string,{binding:EngineBatchBinding;client:CanvasEngineClient}>();
    if(plans.length<2)return bindings;
    const groups=new Map<string,{client:CanvasEngineClient;segments:EngineBatchManifest["segments"]}>();
    const previousManifest=Array.isArray(task.params.engineBatchManifests)?task.params.engineBatchManifests as {base:string;manifest:EngineBatchManifest}[]:undefined;
    const keyFor=(p:H3Plan)=>batchSegmentKey(p.nodeId,p.segmentId);
    for(const p of plans){
        const {project,segment,metadata,defaults,segments}=planner.clips.read(input,p);
        const model=String(extractParams(segment,input.params||{},metadata,defaults).selectedVideoModel||"");
        const target=resolveVideoEngineTarget(stores.settings.get("ai.config"),model);
        if(!target)continue;
        let url:URL;try{url=new URL(target.baseUrl);}catch{continue;}
        if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||url.protocol!=="http:"||url.username||url.password||url.search||url.hash)continue;
        const base=target.baseUrl.replace(/\/+$/,"").replace(/\/v1$/i,"");
        const group=groups.get(base)??{client:new CanvasEngineClient(base,target.token,2000),segments:[]};
        const edge=h3PreviousClip(project,p.nodeId,p.segmentId,segments[p.segmentIndex-1]);
        const motionSource=p.continuation && p.continuation.index>1
            ? plans.find(other=>other.continuation?.group===p.continuation?.group && other.continuation?.index===p.continuation!.index-1) : undefined;
        const dependencyKind=edge.previous?.tailFrameContinuation?"tail_frame":edge.previous?.videoContinuation?"video":
            p.continuation && p.continuation.index>1?"motion_context":undefined;
        const dependency=dependencyKind
            ? depKey(dependencyKind==="motion_context"?motionSource?.nodeId:edge.nodeId,
                dependencyKind==="motion_context"?motionSource?.segmentId:edge.previous?.id,edge.sourceTargetId??p.continuation?.group??keyFor(p))
            :undefined;
        const key=keyFor(p);
        group.segments.push({key,label:`第 ${p.numbering?.clipNumber??p.segmentIndex+1} 段`,model:target.model,
            ...(dependency&&group.segments.some(s=>s.key===dependency)?{dependsOn:dependency}:
                dependency&&dependencyKind?{externalDependency:{key:dependency,kind:dependencyKind,label:edge.sourceClipNumber? `第 ${edge.sourceClipNumber} 段` : "前置片段"}}:{})});
        groups.set(base,group);
    }
    const manifests=previousManifest??[...groups].map(([base,group])=>({base,manifest:{queuePolicy:"exclusive" as const,id:"h3-"+createHash("sha256").update(JSON.stringify([task.id,base])).digest("hex"),segments:group.segments}}));
    if(!previousManifest&&manifests.length)stores.tasks.update(task.id,{params:{engineBatchManifests:manifests,engineBatchJournalPending:true}});
    await Promise.all(manifests.map(async({base,manifest})=>{
        const group=groups.get(base);
        if(group&&await group.client.registerCanvasBatch(manifest).catch(()=>false))
            for(const s of manifest.segments)if(group.segments.some(row=>row.key===s.key&&row.model===s.model))
                bindings.set(s.key,{binding:{id:manifest.id,key:s.key},client:group.client});
    }));
    if(manifests.length) {
        const failed=manifests.flatMap(({manifest})=>manifest.segments).filter(s=>!bindings.has(s.key)).map(s=>s.key);
        stores.tasks.update(task.id,{params:{engineBatchJournalUnavailable:failed,engineBatchJournalPending:true}});
    }
    return bindings;
}

/** Persist the local result before the optional reporting request. This also
 * records rows when the gateway manifest POST itself was unavailable. */
export function persistEngineBatchReport(stores:Stores,taskId:string,plan:H3Plan,state:EngineBatchReport["state"],error?:string) {
    const task=stores.tasks.get(taskId);
    if(!task||!Array.isArray(task.params.engineBatchManifests))return;
    const key=batchSegmentKey(plan.nodeId,plan.segmentId);
    const manifests=task.params.engineBatchManifests as {manifest:EngineBatchManifest}[];
    if(!manifests.some(m=>m.manifest.segments.some(s=>s.key===key)))return;
    const report:EngineBatchReport={key,state,...(error?{error:error.slice(0,12000)}:{})};
    // Updates here are synchronous, and task.params are shallow-merged by the store.
    const pending={...(task.params.engineBatchJournalReports as Record<string,EngineBatchReport>||{}),[key]:report};
    stores.tasks.update(taskId,{params:{engineBatchJournalReports:pending,engineBatchJournalPending:true}});
}
function acknowledgeReport(stores:Stores,taskId:string,report:EngineBatchReport){
    const task=stores.tasks.get(taskId);if(!task)return;
    const pending={...(task.params.engineBatchJournalReports as Record<string,EngineBatchReport>||{})};
    if(JSON.stringify(pending[report.key])!==JSON.stringify(report))return; // newer status won
    delete pending[report.key];
    const acknowledged={...(task.params.engineBatchJournalAcknowledged as Record<string,EngineBatchReport>||{}),[report.key]:report};
    // Retain the dirty marker until terminal receipt replay, including a crash
    // between recording a completion event and sending its report.
    stores.tasks.update(taskId,{params:{engineBatchJournalReports:pending,engineBatchJournalAcknowledged:acknowledged,engineBatchJournalPending:true}});
}
/** Capture the decision at completion, not on a later replay after the user
 * may have switched takes again. Same bytes alone do not prove adoption. */
export function completedBatchState(clip:Record<string,unknown>,childTaskId:string,output:Record<string,unknown>):"written_back"|"selection_skipped" {
    const selected=selectedH3Take(clip);
    return selected?.taskId===childTaskId&&selected.storageKey===output.storageKey?"written_back":"selection_skipped";
}
function completionReportState(payload:Record<string,unknown>):"written_back"|"selection_skipped" {
    return payload.batchState==="selection_skipped"?"selection_skipped":"written_back";
}
const terminal=(task:RuntimeTask|undefined|null)=>Boolean(task&&["succeeded","failed","cancelled"].includes(task.status));
export async function replayEngineBatchJournal(stores:Stores,planner:H3RunPlanner,task:RuntimeTask){
    if(!terminal(task)||task.params.engineBatchJournalPending!==true || !Array.isArray(task.params.engineBatchManifests))return;
    const input=task.input as H3RunInput,plans=input.runPlan?.plans;
    if(!Array.isArray(plans))return;
    const bindings=await registerEngineBatch(stores,planner,task,input,plans);
    const latest=stores.tasks.get(task.id);
    if(!latest||!terminal(latest))return;
    // A clip_completed/reused event is durable before report emission; recover
    // even if the process exited during that short interval.
    const done=new Map<string,EngineBatchReport>();
    for(const event of stores.tasks.events(task.id)){
        if(event.type!=="clip_completed"&&event.type!=="clip_reused"&&event.type!=="specification_mismatch"&&event.type!=="h3_independent_failed")continue;
        const key=batchSegmentKey(String(event.payload.nodeId),String(event.payload.segmentId));
        done.set(key,{key,state:event.type==="clip_completed"?completionReportState(event.payload):event.type==="clip_reused"?"reused":event.type==="h3_independent_failed"&&event.payload.state==="blocked"?"blocked":"failed",...(event.type==="specification_mismatch"||event.type==="h3_independent_failed"?{error:String(event.payload.message??event.payload.error??"成片规格不符").slice(0,12000)}:{})});
    }
    const pending={...Object.fromEntries(done),...(latest.params.engineBatchJournalReports as Record<string,EngineBatchReport>||{})};
    // A later completion event supersedes an old waiting/blocked report.
    for(const [key,report] of done)pending[key]=report;
    const acknowledged=latest.params.engineBatchJournalAcknowledged as Record<string,EngineBatchReport>||{};
    // Recover a terminal cancellation/block even if the process exited before
    // the runner's finally block. Never infer a successful writeback.
    for(const manifest of latest.params.engineBatchManifests as {manifest:EngineBatchManifest}[]){
        for(const segment of manifest.manifest.segments){
            if(!pending[segment.key]&&!acknowledged[segment.key]&&latest.status!=="succeeded")
                pending[segment.key]={key:segment.key,state:latest.status==="cancelled"?"cancelled":"blocked",
                    ...(latest.error?{error:latest.error.slice(0,12000)}:{})};
        }
    }
    for(const [key,report] of Object.entries(pending)){
        if(JSON.stringify(acknowledged[key])===JSON.stringify(report))delete pending[key];
    }
    stores.tasks.update(task.id,{params:{engineBatchJournalReports:pending,engineBatchJournalPending:true}});
    // Bound each sweep: a gateway outage must not stall normal task recovery.
    await Promise.all(Object.values(pending).filter(report=>bindings.has(report.key)).slice(0,12).map(async report=>{
        if(!terminal(stores.tasks.get(task.id)))return;
        const row=bindings.get(report.key);
        if(row&&await row.client.reportCanvasBatch(row.binding.id,report).catch(()=>false))acknowledgeReport(stores,task.id,report);
    }));
    const after=stores.tasks.get(task.id);
    if(after&&terminal(after)&&Object.keys(after.params.engineBatchJournalReports as object||{}).length===0&&!(after.params.engineBatchJournalUnavailable as unknown[]|undefined)?.length)
        stores.tasks.update(task.id,{params:{engineBatchJournalPending:false}});
}

export async function reportEngineBatch(stores:Stores,taskId:string,bindings:Awaited<ReturnType<typeof registerEngineBatch>>,plan:H3Plan,state:EngineBatchReport["state"],error?:string){
    try{
        if(state==="written_back"){
            const completed=[...stores.tasks.events(taskId)].reverse().find(e=>e.type==="clip_completed"&&e.payload.nodeId===plan.nodeId&&e.payload.segmentId===plan.segmentId);
            if(completed)state=completionReportState(completed.payload);
        }
        persistEngineBatchReport(stores,taskId,plan,state,error);
    }catch{return; /* Observability must not fail generation or report unverified state. */}
    const row=bindings.get(batchSegmentKey(plan.nodeId,plan.segmentId));
    if(row){
        const report:EngineBatchReport={key:row.binding.key,state,...(error?{error:error.slice(0,12000)}:{})};
        if(await row.client.reportCanvasBatch(row.binding.id,report).catch(()=>false)){try{acknowledgeReport(stores,taskId,report);}catch{/* Keep the durable report for replay. */}}
    }
}

import { createHash } from "node:crypto";
import type { RuntimeTask } from "../db.js";
import type { Stores } from "../stores/types.js";
import { h3PreviousClip } from "./h3-boundary-source.js";
import { type H3Plan, type H3RunInput, extractParams } from "./h3-run-input.js";
import type { H3RunPlanner } from "./h3-run-planner.js";
import { CanvasEngineClient } from "./engine-client.js";
import { resolveVideoEngineTarget } from "./workflow-revision-pin.js";

export type EngineBatchBinding = { id:string; key:string };
export type EngineBatchReport = { key:string; state:"waiting"|"blocked"|"reused"|"written_back"|"failed"|"cancelled"|"reconciling"|"awaiting_confirmation"; error?:string };
export const batchSegmentKey=(nodeId:string,segmentId:string)=>createHash("sha256").update(JSON.stringify([nodeId,segmentId])).digest("hex");

/** Manifest is observability only; the existing H3 runner remains authoritative
 * for dependency readiness, admission, retry, and exact selected-media writeback. */
export async function registerEngineBatch(stores:Stores, planner:H3RunPlanner, task:RuntimeTask, input:H3RunInput, plans:H3Plan[]) {
    const bindings=new Map<string,{binding:EngineBatchBinding;client:CanvasEngineClient}>();
    if(plans.length<2)return bindings;
    const groups=new Map<string,{client:CanvasEngineClient;segments:{key:string;label:string;model:string;dependsOn?:string}[]}>();
    const keyFor=(p:H3Plan)=>batchSegmentKey(p.nodeId,p.segmentId);
    for(const p of plans){
        const {project,segment,metadata,defaults,segments}=planner.clips.read(input,p);
        const model=String(extractParams(segment,input.params||{},metadata,defaults).selectedVideoModel||"");
        const target=resolveVideoEngineTarget(stores.settings.get("ai.config"),model);
        if(!target)continue;
        let url:URL;try{url=new URL(target.baseUrl);}catch{continue;}
        if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||url.protocol!=="http:")continue;
        const base=target.baseUrl.replace(/\/+$/,"").replace(/\/v1$/i,"");
        const group=groups.get(base)??{client:new CanvasEngineClient(base,target.token,2000),segments:[]};
        const edge=h3PreviousClip(project,p.nodeId,p.segmentId,segments[p.segmentIndex-1]);
        const dependency=edge.previous?.id&&(edge.previous.tailFrameContinuation||edge.previous.videoContinuation)
            ?batchSegmentKey(edge.nodeId,String(edge.previous.id)):undefined;
        const key=keyFor(p);
        group.segments.push({key,label:`第 ${p.numbering?.clipNumber??p.segmentIndex+1} 段`,model:target.model,
            ...(dependency&&group.segments.some(s=>s.key===dependency)?{dependsOn:dependency}:{})});
        groups.set(base,group);
    }
    await Promise.all([...groups].map(async([base,group])=>{
        const id="h3-"+createHash("sha256").update(JSON.stringify([task.id,base])).digest("hex");
        if(await group.client.registerCanvasBatch({id,segments:group.segments}).catch(()=>false))
            for(const s of group.segments)bindings.set(s.key,{binding:{id,key:s.key},client:group.client});
    }));
    return bindings;
}

export async function reportEngineBatch(bindings:Awaited<ReturnType<typeof registerEngineBatch>>,plan:H3Plan,state:EngineBatchReport["state"],error?:string){
    const row=bindings.get(batchSegmentKey(plan.nodeId,plan.segmentId));
    if(row)await row.client.reportCanvasBatch(row.binding.id,{key:row.binding.key,state,...(error?{error:error.slice(0,12000)}:{})}).catch(()=>false);
}

import type { Stores } from '../stores/types.js';
import { CanvasEngineClient } from './engine-client.js';
import { resolveChannelLimit } from './channel-concurrency.js';
import { channelIdOfModel } from './channel-slot.js';
import { h3ConfirmationKind } from './h3-cache.js';
import { h3PreviousClip } from './h3-boundary-source.js';
import { projectH3Submission } from './h3-child-submission.js';
import { h3VideoSettings } from './h3-video-request.js';
import type { H3RunPlanner } from './h3-run-planner.js';
import { type H3Plan, type H3RunInput, withPlannedSeed } from './h3-run-input.js';
import { normalizeWorkflowEngineUrl, resolveVideoEngineTarget, sameWorkflowPin, workflowPinFor, type WorkflowRevisionPin } from './workflow-revision-pin.js';
import type { registerEngineBatch } from './engine-batch-journal.js';
import { batchSegmentKey } from './engine-batch-journal.js';

export type H3LocalQueue = { version:1; id:string; pin:WorkflowRevisionPin; channelId:string };

/** Only incoming edges constrain admission; an outgoing switch does not make
 * its source depend on the physical preceding Clip. Resolve frozen identities. */
export function localQueueDependency(planner:H3RunPlanner,input:H3RunInput,plan:H3Plan){
    const clip=planner.clips.read(input,plan);
    const edge=h3PreviousClip(clip.project,plan.nodeId,plan.segmentId,clip.segments[plan.segmentIndex-1]);
    return edge.previous?.tailFrameContinuation||edge.previous?.videoContinuation
        ? {nodeId:edge.nodeId,segmentId:String(edge.previous.id||''),tail:edge.previous.tailFrameContinuation===true}:undefined;
}

export function h3LocalQueueCapacity(stores:Stores,queue:H3LocalQueue){
    const config=stores.settings.get('ai.config');
    return Math.min(3,resolveChannelLimit(config,undefined)||3,resolveChannelLimit(config,queue.channelId)||3,
        resolveChannelLimit(config,channelIdOfModel(queue.pin.model))||3);
}

/** Opt-in only for a reviewed, pure batch of Clips on one verified
 * local ComfyUI prompt queue. Explicit video edges consume only an exact
 * completed predecessor from the same reviewed batch. Tail-frame, Motion
 * Context, cached and confirmation workloads retain the serial runner. */
export async function inspectH3LocalQueue(stores:Stores,planner:H3RunPlanner,input:H3RunInput,plans:H3Plan[],bindings:Awaited<ReturnType<typeof registerEngineBatch>>):Promise<H3LocalQueue|undefined>{
    if(!input.executionOnly||!input.runPlan||plans.length<2||input.runPlan.resumeSeed||!bindings.size)return;
    try{
        const config=stores.settings.get('ai.config');
        let queue:H3LocalQueue|undefined;
        const inspected=new Map<string,Awaited<ReturnType<CanvasEngineClient['modelInfo']>>>();
        const earlier=new Set<string>();
        for(const plan of plans){
            const clip=planner.clips.read(input,plan);
            const override=withPlannedSeed(input,plan,planner.clips.continuationOverride(input,plan,input.params||{}));
            const cache=planner.clips.cacheState(input,plan,override,new Map());
            const {params,segment}=cache;
            const previous=h3PreviousClip(clip.project,plan.nodeId,plan.segmentId,clip.segments[plan.segmentIndex-1]).previous;
            const dependency=previous?.tailFrameContinuation||previous?.videoContinuation
                ? localQueueDependency(planner,input,plan):undefined;
            // Do not expand this proof to external/tail/Motion Context sources.
            // Same-batch native video only; the normal child path decides latent vs MP4.
            if(dependency&&(dependency.tail||!earlier.has(batchSegmentKey(dependency.nodeId,dependency.segmentId))))return;
            if(plan.continuation||segment.motionContextEnabled===true||params.motionContextEnabled===true||segment.tailFrameContinuation===true||params.tailFrameContinuation===true
                ||h3ConfirmationKind(segment,params)||params.faceRefineEnabled===true||(!input.forceRegenerate&&segment.inputOutdated!==true&&cache.output))return;
            const planKey=batchSegmentKey(plan.nodeId,plan.segmentId);
            earlier.add(planKey);
            const row=bindings.get(planKey);
            if(!row)return;
            const model=String(params.selectedVideoModel||'');
            const target=resolveVideoEngineTarget(config,model);
            if(!target||channelIdOfModel(model)!==target.channelId||!/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/v1)?\/?$/.test(target.baseUrl))return;
            const projected=projectH3Submission(clip,params,config,previous);
            const {runTarget}=h3VideoSettings(segment,clip.metadata,params,projected.taskMode,plan.numbering?.duration);
            if(runTarget==='cloud')return; // The gateway attests a fixed local route even for automatic UI engine selection.
            const count=projected.selected.imageRefs.length+projected.selected.videoRefs.length+projected.selected.audioRefs.length;
            const key=JSON.stringify([target.channelId,target.baseUrl,target.model,count]);
            let info=inspected.get(key);
            if(!info){info=await new CanvasEngineClient(target.baseUrl,target.token,2000).modelInfo(target.model,{referenceCount:count,executionOnly:true});inspected.set(key,info);}
            if(!info.fixedLocalPromptQueue||!info.workflowRevision||!info.executionOnlyAllowed||info.dynamicRouting||info.driver==='tela'||info.runTarget!=='local')return;
            const pin:WorkflowRevisionPin={model,baseUrl:normalizeWorkflowEngineUrl(target.baseUrl),engineModel:target.model,revision:info.workflowRevision};
            const reviewed=workflowPinFor(input.expectedWorkflowRevisions,plan.segmentId);
            if(reviewed&&!sameWorkflowPin({...reviewed,engineModel:reviewed.engineModel??target.model},pin))return;
            const next:H3LocalQueue={version:1,id:info.fixedLocalPromptQueue,pin,channelId:target.channelId};
            if(queue&&(queue.id!==next.id||queue.channelId!==next.channelId||!sameWorkflowPin(queue.pin,pin)))return;
            queue=next;
        }
        return queue&&h3LocalQueueCapacity(stores,queue)>1?queue:undefined;
    }catch{return undefined;}
}

import type { Stores } from "../stores/types.js";
import type { FolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { folderExecutionHash } from "@basketikun/canvas-agent/drama/folder-execution";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import type { EngineBatchBinding, EngineBatchManifest } from "../canvas/engine-batch-journal.js";
import { archivedVideoReceipt,videoSubmissionNeedsReconciliation } from "../canvas/video-submission-recovery.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";

export type FolderBatchTarget = {episodeId:string;clipId:string;model:string;
    predecessor?:{episodeId:string;clipId:string;mode:"selected"|"planned"}};
export const folderBatchKey = (episodeId:string,clipId:string) => folderExecutionHash([episodeId,clipId]);

function localTarget(stores:Stores,model:string){
    const target=resolveVideoEngineTarget(stores.settings.get("ai.config"),model);
    if(!target)return;
    try{
        const url=new URL(target.baseUrl);
        if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||url.protocol!=="http:"||url.username||url.password||url.search||url.hash)return;
        return {...target,baseUrl:target.baseUrl.replace(/\/+$/,"").replace(/\/v1$/i,"")};
    }catch{return;}
}
type OriginalManifest={base:string;manifest:EngineBatchManifest};
export type FolderBatchEntry = {binding:EngineBatchBinding;client:CanvasEngineClient;base:string;model:string;registered:boolean;manifest:EngineBatchManifest};
const manifestSetting=(planId:string)=>"folder.batch.manifest."+planId;
export async function registerFolderBatch(stores:Stores,project:FolderProject,planId:string,targets:FolderBatchTarget[]){
    const groups=new Map<string,{client:CanvasEngineClient;segments:EngineBatchManifest["segments"]}>();
    const bindings=new Map<string,FolderBatchEntry>();
    if(targets.length<2)return bindings;
    for(const [ordinal,t] of targets.entries()){
        const target=localTarget(stores,t.model);if(!target)continue;
        const group=groups.get(target.baseUrl)??{client:new CanvasEngineClient(target.baseUrl,target.token,2000),segments:[]};
        const key=folderBatchKey(t.episodeId,t.clipId);
        const ep=project.episodes[t.episodeId];
        if(!ep)continue;
        const pred=t.predecessor;
        const dependency=pred&&folderBatchKey(pred.episodeId,pred.clipId);
        group.segments.push({key,label:`批次第 ${ordinal+1} 段 · ${t.episodeId}/${t.clipId}`.slice(0,120),model:target.model,
            ...(dependency&&pred?.mode==="planned"&&group.segments.some(s=>s.key===dependency)?{dependsOn:dependency}:
                dependency?{externalDependency:{key:dependency,kind:"tail_frame",label:"前置片段"}}:{})});
        groups.set(target.baseUrl,group);
    }
    // A replay must not rename/reorder a previously registered batch based on
    // edits to the current project or any changed gateway routing.
    const key=manifestSetting(planId);
    const saved=stores.settings.get(key);
    const manifests:OriginalManifest[]=Array.isArray(saved)?saved:[...groups].flatMap(([base,group])=>{
        const rows:OriginalManifest[]=[];
        for(let offset=0;offset<group.segments.length;offset+=2000){
            const slice=group.segments.slice(offset,offset+2000),keys=new Set(slice.map(s=>s.key));
            const segments=slice.map(s=>{
                if(!s.dependsOn||keys.has(s.dependsOn))return s;
                const {dependsOn,...rest}=s;
                return {...rest,externalDependency:{key:dependsOn,kind:"tail_frame" as const,label:"前置片段"}};
            });
            rows.push({base,manifest:{queuePolicy:"exclusive" as const,id:"folder-"+folderExecutionHash([planId,base,...(offset?[offset]:[])]),segments}});
        }
        return rows;
    });
    if(!Array.isArray(saved)&&manifests.length)stores.settings.set(key,manifests);
    await Promise.all(manifests.map(async ({base,manifest})=>{
        const group=groups.get(base);if(!group)return;
        const registered=await group.client.registerCanvasBatch(manifest).catch(()=>false);
        for(const row of manifest.segments){
            if(group.segments.some(s=>s.key===row.key&&s.model===row.model))
                bindings.set(row.key,{binding:{id:manifest.id,key:row.key},client:group.client,base,model:row.model,registered,manifest});
        }
    }));
    return bindings;
}

/** A report follows the actual durable capture intent, never the engine's success alone.
 * The local attempt is authoritative and the gateway can be disconnected. */
export async function reportFolderCapture(stores:Stores,taskId:string){
    const task=stores.tasks.get(taskId),intent=stores.tasks.folderCaptureIntent(taskId);
    if(!task||!intent||!task.input.folderExecution||!task.input.folderBatchJournal)return;
    const journal=task.input.folderBatchJournal as {binding:EngineBatchBinding;planId:string};
    const binding=journal.binding;
    if(binding.key!==folderBatchKey(intent.episodeId,intent.clipId))return;
    const raw=task.input.folderExecution as {scope?:string;attemptId?:string;inputHash?:string};
    if(raw.scope!==intent.scope||raw.attemptId!==intent.attemptId||raw.inputHash!==intent.inputHash)return;
    const target=localTarget(stores,String(task.input.model??""));
    const pin=task.input.workflowRevisionPin as {baseUrl?:string;engineModel?:string}|undefined;
    if(!target||!pin||target.baseUrl!==pin.baseUrl?.replace(/\/+$/,"").replace(/\/v1$/i,"")||target.model!==pin.engineModel)return;
    const uncertain=videoSubmissionNeedsReconciliation(task,stores.tasks.events(taskId))||Boolean(archivedVideoReceipt(task));
    const state=intent.state==="selected"?"written_back":intent.state==="captured"?"archived":intent.state==="selection-skipped"?"selection_skipped":
        uncertain||intent.state==="blocked"&&task.status==="succeeded"?"reconciling":task.status==="failed"?"failed":task.status==="cancelled"?"cancelled":undefined;
    if(!state)return;
    const report={key:binding.key,state,...(intent.reason||task.error?{error:String(intent.reason||task.error).slice(0,12000)}:{})};
    const version=folderExecutionHash(report);
    if(task.params.folderBatchReportedVersion===version)return;
    const client=new CanvasEngineClient(target.baseUrl,target.token,2000);
    if(!task.input.canvasBatch){
        const manifests=stores.settings.get(manifestSetting(journal.planId));
        const original=Array.isArray(manifests)&&manifests.find((row:OriginalManifest)=>row.base===target.baseUrl&&row.manifest.id===binding.id&&row.manifest.segments.some(s=>s.key===binding.key&&s.model===target.model));
        if(!original||!await client.registerCanvasBatch(original.manifest).catch(()=>false))return;
    }
    if(await client.reportCanvasBatch(binding.id,report).catch(()=>false))
        stores.tasks.update(taskId,{params:{folderBatchReportedVersion:version,folderBatchReportedCaptureState:intent.state,folderBatchReportedTaskStatus:task.status}});
}

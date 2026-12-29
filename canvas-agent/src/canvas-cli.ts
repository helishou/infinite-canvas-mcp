#!/usr/bin/env node
import { createBackendClient } from "./runtime/comfy-client.js";
import { executeProductionTool } from "./drama/production-tools.js";
import { inspectEpisode,checkoutEpisode,checkoutProject,diffEpisode,applyEpisode } from "./drama/episode-workspace.js";
import { realpathSync,readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { directorReviewPath,directorVisualReviewInput,directorVisualInspectionInput,directorVisualRepairInput,directorVisualRepairEditInput,directorVisualRepairPath } from "./drama/director-review-api.js";
import { episodeFinalInputSummary } from "./drama/clip-freshness.js";
import { fetchWorkspaceMedia } from "./drama/workspace-media.js";
import { pipelineRequest,deliverySchema } from "./drama/pipeline-api.js";
import { BackendClientError, type BackendClient } from "./runtime/backend-client.js";

const usage = "canvas media fetch --storage-key KEY --sha256 HASH --out FILE | canvas project inspect --drama ID | canvas project checkout --drama ID --dir DIR [--episodes ID,...] | canvas episode deliver --drama ID --episode ID --operation-id UUID | canvas episode progress|watch --drama ID --episode ID [--operation-id UUID] | canvas episode render --episode ID | canvas episode inspect --episode ID | canvas episode checkout --episode ID --dir DIR | canvas diff DIR | canvas apply DIR --edit-only | canvas episode preflight --episode ID | canvas episode run --episode ID --run-id ID --revision N --targets segment:ID,... | canvas episode results|review --episode ID | canvas episode inspect-visual --episode ID --target ID --basis HASH --model MODEL | canvas episode record-review --episode ID --target ID --basis HASH --decision STATUS --note TEXT --operation-id ID | canvas episode repair-edit --episode ID --target ID --basis HASH --prompt-file FILE --operation-id ID | canvas episode repair --drama ID --episode ID --target ID --basis HASH [--edit-operation-id ID] | canvas episode submission --episode ID --target ID | canvas run status|watch|pause|resume --episode ID --run-id ID";
function parse(args:string[]) {
    const position:string[]=[], flags:Record<string,string|boolean>=Object.create(null);
    for(let i=0;i<args.length;i++){
        const v=args[i];
        if(!v.startsWith("--")){position.push(v);continue;}
        if(Object.hasOwn(flags,v))throw new Error("Repeated flag: "+v);
        if(v==="--edit-only")flags[v]=true;
        else {const value=args[++i];if(!value||value.startsWith("--"))throw new Error("Missing "+v);flags[v]=value;}
    }
    return {position,flags};
}
export async function runCanvasCli(args:string[]) {
    if(args.length===0||args[0]==="--help"||args[0]==="-h")return {usage};
    const {position,flags}=parse(args);
    const flag=(key:string)=>{const val=flags[key];if(typeof val!=="string"||!val.trim())throw new Error("Missing "+key);return val;};
    const allowed=(keys:string[],length:number)=>{if(position.length!==length||Object.keys(flags).some(key=>!keys.includes(key)))throw new Error(usage);};
    const api=createBackendClient(process.env.INFINITE_CANVAS_BACKEND_URL || "http://127.0.0.1:"+(Number(process.env.INFINITE_CANVAS_BACKEND_PORT)||17370));
    const owner=()=>({kind:"episode" as const,id:flag("--episode")});
    if(position[0]==="media"&&position[1]==="fetch"){allowed(["--storage-key","--sha256","--out"],2);return fetchWorkspaceMedia(api,flag("--storage-key"),flag("--sha256"),flag("--out"));}
    if(position[0]==="diff"){allowed([],2);return diffEpisode(position[1]);}
    if(position[0]==="apply"){allowed(["--edit-only"],2);if(flags["--edit-only"]!==true)throw new Error("Explicit --edit-only is required");return applyEpisode(api,position[1]);}
    if(position[0]==="project"&&position[1]==="checkout"){
        allowed(["--drama","--dir","--episodes"],2);
        const episodeIds=flags["--episodes"]?flag("--episodes").split(",").map(id=>id.trim()):undefined;
        if(episodeIds?.some(id=>!id))throw new Error("Invalid episode IDs");
        return checkoutProject(api,flag("--drama"),flag("--dir"),episodeIds);
    }
    if(position[0]==="project"&&position[1]==="inspect"){
        allowed(["--drama"],2);
        const dramaId=encodeURIComponent(flag("--drama"));
        const [project,assetCoverage,production]=await Promise.all([
            api.get("/drama/projects/"+dramaId+"?view=summary"),
            api.get("/drama/projects/"+dramaId+"/production/asset-coverage?catalogOnly=true"),
            api.get("/drama/projects/"+dramaId+"/episodes?view=summary&pageSize=100")
        ]);
        return {project,assetCoverage,production};
    }
    if(position[0]==="episode"){
        if(position[1]==="deliver"){
            allowed(["--drama","--episode","--operation-id","--model","--resolution","--aspect-ratio"],2);
            const delivery=deliverySchema.parse({operationId:flag("--operation-id"),
                ...(flags["--model"]?{model:flag("--model")}:{}) ,
                ...(flags["--resolution"]?{resolution:flag("--resolution")}:{}) ,
                ...(flags["--aspect-ratio"]?{aspectRatio:flag("--aspect-ratio")}:{}) });
            const req=pipelineRequest(flag("--drama"),"generate_segments",{episodeId:owner().id,delivery});
            return api.post(req.path,req.body);
        }
        if(position[1]==="progress"||position[1]==="watch"){
            allowed(["--drama","--episode","--operation-id"],2);
            const input={dramaId:flag("--drama"),episodeId:owner().id,operationId:flags["--operation-id"]?flag("--operation-id"):undefined};
            return position[1]==="progress"?readDeliveryProgress(api,input):watchDelivery(api,input,receipt=>console.log(JSON.stringify(receipt)));
        }
        if(position[1]==="render"){
            allowed(["--episode"],2);
            // Reuse the existing composition service. No new video generation,
            // no forced recompose, and no automatic retry on an unknown result.
            return api.post("/drama/episodes/"+encodeURIComponent(owner().id)+"/final/recompose",{force:false});
        }
        if(position[1]==="inspect"){allowed(["--episode"],2);return inspectEpisode(api,owner());}
        if(position[1]==="checkout"){allowed(["--episode","--dir"],2);return checkoutEpisode(api,owner(),flag("--dir"));}
        if(position[1]==="inspect-visual"){
            allowed(["--episode","--target","--basis","--model"],2);
            const input=directorVisualInspectionInput.parse({targetId:flag("--target"),basis:flag("--basis"),model:flag("--model")});
            return api.post(directorReviewPath(owner().id,"director-visual-inspection"),input);
        }
        if(position[1]==="record-review"){
            allowed(["--episode","--target","--basis","--decision","--note","--operation-id"],2);
            const input=directorVisualReviewInput.parse({targetId:flag("--target"),basis:flag("--basis"),decision:flag("--decision"),note:flag("--note"),operationId:flag("--operation-id")});
            return api.post(directorReviewPath(owner().id,"director-visual-review"),input);
        }
        if(position[1]==="repair-edit"){
            allowed(["--episode","--target","--basis","--prompt-file","--operation-id"],2);
            const input=directorVisualRepairEditInput.parse({targetId:flag("--target"),basis:flag("--basis"),prompt:readFileSync(flag("--prompt-file"),"utf8"),operationId:flag("--operation-id")});
            return api.post(directorReviewPath(owner().id,"director-visual-repair-edit"),input);
        }
        if(position[1]==="repair"){
            allowed(["--drama","--episode","--target","--basis","--edit-operation-id"],2);
            const input=directorVisualRepairInput.parse({episodeId:owner().id,targetId:flag("--target"),basis:flag("--basis"),...(flags["--edit-operation-id"]?{editOperationId:flag("--edit-operation-id")}:{})});
            return api.post(directorVisualRepairPath(flag("--drama")),input);
        }
        if(position[1]==="review"){
            allowed(["--episode","--target"],2);
            return api.get(directorReviewPath(owner().id,"director-prompt-audit")+(flags["--target"]?"?targetId="+encodeURIComponent(flag("--target")):""));
        }
        if(position[1]==="submission"){
            allowed(["--episode","--target"],2);
            return api.get("/drama/episodes/"+encodeURIComponent(owner().id)+"/production/segment-submission-receipt?targetId="+encodeURIComponent(flag("--target")));
        }
        if(position[1]==="preflight"){allowed(["--episode"],2);return api.get("/drama/episodes/"+encodeURIComponent(owner().id)+"/prerun?includeAll=true");}
        if(position[1]==="run"){
            allowed(["--episode","--run-id","--revision","--targets"],2);
            const runId=flag("--run-id"),expectedRevision=Number(flag("--revision")),targets=flag("--targets").split(",");
            if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0||targets.some(t=>!t.trim()))throw new Error("Invalid revision or targets");
            return executeProductionTool(api,"production_start_run",{...owner(),runId,idempotencyKey:runId,expectedRevision,targets,inputBasis:"canvas",scope:"selected"});
        }
        if(position[1]==="results"){
            allowed(["--episode"],2);
            const snapshot=await inspectEpisode(api,owner());
            const finalInputSummary=episodeFinalInputSummary(snapshot.finalResource,snapshot.clips.map(clip=>({
                targetId:clip.targetId,nodeId:clip.nodeId,segmentId:clip.segmentId,duration:clip.duration,
                actualDuration:typeof clip.selectedResult?.durationMs==="number"?clip.selectedResult.durationMs/1000:undefined,
                storageKey:clip.selectedResult?.storageKey,generationLogId:clip.selectedResult?.generationLogId,inputOutdated:clip.selectedResult?.inputOutdated,
            })));
            return {owner:snapshot.owner,finalResource:snapshot.finalResource??null,finalInputSummary,
                clips:snapshot.clips.map(({targetId,clipNumber,bindingStatus,selectedResult})=>({targetId,clipNumber,bindingStatus,selectedResult:selectedResult??null}))};
        }
    }
    if(position[0]==="run"&&["status","watch","pause","resume"].includes(position[1])){
        allowed(["--episode","--run-id"],2);
        const input={...owner(),runId:flag("--run-id")};
        if(position[1]==="watch")return watchRun(api,input,receipt=>console.log(JSON.stringify(receipt)));
        if(position[1]==="pause")return executeProductionTool(api,"production_pause_run",input);
        if(position[1]==="resume")return executeProductionTool(api,"production_resume_run",input);
        return executeProductionTool(api,"production_get_batch",input);
    }
    throw new Error(usage);
}
type WatchApi=Pick<BackendClient,"get"|"post"|"backendUrl"|"backendToken">;
type DeliveryWatch={dramaId:string;episodeId:string;operationId?:string};
async function readDeliveryProgress(api:WatchApi,input:DeliveryWatch){
    const result=await api.get<{progress?:{operationId?:string;render?:string;paused?:boolean;waitingForReview?:number;firstFailure?:unknown}|null}>("/drama/"+encodeURIComponent(input.dramaId)+"/pipeline/status?view=episode_progress&episodeId="+encodeURIComponent(input.episodeId));
    if(input.operationId&&result.progress?.operationId!==input.operationId)throw new Error("The requested delivery is no longer the current episode run; do not submit a replacement");
    return result;
}
/** Read the actual scheduler's receipt after subscribing, not a separate
 * progress store. A generation failure/approval wait is an actionable exit;
 * stopping the CLI never stops the persisted delivery. */
export async function watchDelivery(api:WatchApi,input:DeliveryWatch,onUpdate:(receipt:unknown)=>void){
    return watchEvents(api,async()=>{
        const result=await readDeliveryProgress(api,input);
        const progress=result.progress;
        if(!progress)throw new Error("Episode has no current production progress");
        if(!input.operationId){
            if(!progress.operationId)throw new Error("Episode has no registered delivery");
            input={...input,operationId:progress.operationId};
        }
        return {result,identity:progress,stop:!!(progress.firstFailure||progress.paused||progress.waitingForReview||["succeeded","failed","canceled"].includes(progress.render||""))};
    },event=>event.entityId===input.episodeId&&(
        (["production.run.blocked","production.run.completed"].includes(event.type)&&event.operationId===input.operationId)||
        event.type==="production.segment-video.settled"||event.type==="final-recomposed")
        ||event.type==="production.pipeline.changed"&&event.entityId===input.dramaId,onUpdate);
}
export async function watchRun(api:WatchApi, input:{kind:"episode";id:string;runId:string}, onUpdate:(receipt:unknown)=>void) {
    return watchEvents(api,async()=>{
        const result:any=await executeProductionTool(api,"production_get_batch",input);
        if(!result.run)throw new Error("Run not found: "+input.runId);
        return {result,identity:result.run,stop:["succeeded","failed","retired","cancelled","paused","awaiting_review"].includes(result.run.status)};
    },event=>event.type==="drama-production.updated"&&event.entityId===input.id&&event.payload?.runId===input.runId,onUpdate);
}
/** One subscription, one initial snapshot, then refresh only for matching
 * events. Shared by selected batch and full episode delivery. */
async function watchEvents<T>(api:WatchApi,read:()=>Promise<{result:T;identity:unknown;stop:boolean}>,matches:(event:any)=>boolean,onUpdate:(receipt:unknown)=>void){
    const stream=await fetch(api.backendUrl+"/events",{headers:{authorization:"Bearer "+api.backendToken},redirect:"error"});
    if(!stream.ok||!stream.body)throw new Error("Event stream unavailable; use the same run ID to reconnect");
    const reader=stream.body.getReader(), decoder=new TextDecoder();
    let last="",buffer="",firstSync=true;
    const reconcile=async()=>{
        const result=await read(),key=JSON.stringify(result.identity);
        if(key!==last){last=key;onUpdate(result.result);}
        return result;
    };
    try {
        const initial=await reconcile();
        if(initial.stop)return initial.result;
        while(true){
            const {value,done}=await reader.read();
            if(done)throw new Error("Event stream disconnected; reconnect with the same run ID");
            buffer+=decoder.decode(value,{stream:true}).replace(/\r/g,"");
            let end:number;
            while((end=buffer.indexOf("\n\n"))>=0){
                const event=buffer.slice(0,end);buffer=buffer.slice(end+2);
                const data=event.split("\n").filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trimStart()).join("\n");
                if(!data)continue;
                const eventName=event.split("\n").find(line=>line.startsWith("event:"))?.slice(6).trim();
                if(eventName==="events.sync"&&firstSync){firstSync=false;continue;}
                const value=JSON.parse(data);
                if(matches(value)||eventName==="events.sync"){
                    const verified=await reconcile();if(verified.stop)return verified.result;
                }
            }
        }
    }finally{await reader.cancel().catch(()=>{});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
    runCanvasCli(process.argv.slice(2)).then(value=>console.log(JSON.stringify(value,null,2))).catch(error=>{
        const data=error instanceof BackendClientError?{code:error.code,status:error.status,diagnostics:error.diagnostics,nextActions:error.nextActions}: {};
        console.error(JSON.stringify({ok:false,error:error instanceof Error?error.message:String(error),...data}));process.exitCode=1;
    });
}

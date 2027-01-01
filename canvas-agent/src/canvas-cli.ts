#!/usr/bin/env node
import { createBackendClient } from "./runtime/comfy-client.js";
import { executeProductionTool } from "./drama/production-tools.js";
import { inspectEpisode,checkoutEpisode,checkoutProject,diffEpisode,applyEpisode } from "./drama/episode-workspace.js";
import { realpathSync,readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { directorReviewPath,directorVisualReviewInput,directorVisualInspectionInput,directorVisualRepairInput,directorVisualRepairEditInput,directorVisualRepairPath } from "./drama/director-review-api.js";
import { episodeFinalInputSummary } from "./drama/clip-freshness.js";
import { fetchWorkspaceMedia } from "./drama/workspace-media.js";
import { pipelineRequest,deliverySchema } from "./drama/pipeline-api.js";
import { BackendClientError, type BackendClient } from "./runtime/backend-client.js";
import { FolderValidationError } from "./drama/folder-project.js";
import { FolderEditConflict } from "./drama/folder-transactions.js";
import { runFolderCli } from "./drama/folder-cli.js";
import { applyEpisodeSceneReferenceBatch,previewEpisodeSceneReferenceBatch,auditEpisodeReferences } from "./drama/episode-scene-reference-batch.js";
import { readFolderProject } from "./drama/folder-project.js";
import { previewEpisodeReferenceBatch,applyEpisodeReferenceBatch } from "./drama/episode-reference-batch.js";
import { readEpisodeReferenceReview, applyEpisodeReferenceReview } from "./drama/episode-reference-review.js";
import { episodeHandoff, folderHandoff } from "./drama/jianying-handoff.js";

const usage = "canvas capabilities [DIR | --episode ID] | canvas rules inspect DIR --episode ID | canvas storyboard budget|audit|context DIR --episode ID [--clips ID,...] | canvas production preview DIR (--episodes ID,... | --episode ID --clips ID,...) [--model MODEL] [--size WxH] | canvas production start DIR --plan FILE --execution-only | canvas production status DIR [--plan-id ID] | canvas production pause|resume|cancel DIR --plan-id ID | canvas edit-history checkpoint DIR [--operator TEXT] | canvas edit-history list DIR | canvas edit-history diff DIR --snapshot ID | canvas edit-history restore-preview DIR --snapshot ID --episode ID | canvas edit-history restore-apply DIR --plan FILE --edit-only | canvas project media-usage DIR | canvas project gc-preview DIR | canvas structure split-clip-preview DIR --request FILE | canvas structure split-clip-apply DIR --plan FILE --edit-only | canvas structure merge-clips-preview DIR --request FILE | canvas structure merge-clips-apply DIR --plan FILE --edit-only | canvas structure split-shot-preview DIR --request FILE | canvas structure split-shot-apply DIR --plan FILE --edit-only | canvas structure move-clip-preview DIR --request FILE | canvas structure move-clip-apply DIR --plan FILE --edit-only | canvas refs scene-preview DIR --episode ID --scene ID --asset ID [--look ID] [--clips ID,...] | canvas refs scene-apply DIR --plan FILE --edit-only | canvas refs episode-scene-preview --episode ID --asset ID [--binding ID] [--clips ID,...] | canvas refs episode-scene-apply --plan FILE --edit-only | canvas refs repair-preview --episode ID [--clips ID,...] | canvas refs repair-apply --plan FILE --edit-only | canvas refs review-context --episode ID [--clips ID,...] | canvas refs review-apply --episode ID --plan FILE --edit-only | canvas refs audit [DIR] --episode ID [--clips ID,...] [--details] | canvas project init DIR --title TITLE [--id ID] | canvas project validate DIR --offline | canvas refs compare DIR --asset ID --look ID [--episode ID] | canvas refs pin DIR --episode ID --clip ID --asset ID --look ID [--shot ID] | canvas refs pin-apply DIR --plan FILE --edit-only | canvas refs inherit DIR --episode ID --clip ID --asset ID [--shot ID] | canvas refs inherit-apply DIR --plan FILE --edit-only | canvas edit preview DIR --plan FILE | canvas edit apply DIR --plan FILE --edit-only [--receipt FILE] | canvas edit verify DIR [--receipt FILE] | canvas generate plan DIR --episode ID [--clips ID,...] | canvas project doctor DIR | canvas project inspect DIR [--episode ID | --asset ID | --issues] | canvas refs explain DIR --episode ID --clip ID | canvas project continuity DIR --episode ID | canvas folder migrate-preview DIR --drama ID [--episodes ID,...] | canvas folder migrate-copy DIR --drama ID [--episodes ID,...] --basis HASH | canvas folder migrate-verify DIR | canvas folder handoff DIR --episode ID (--preview | --zip FILE --revision HASH [--allow-stale]) | canvas folder models DIR | canvas folder preview DIR --episode ID --clip ID --model ID [--size WxH] | canvas folder run DIR --episode ID --clip ID --model ID [--size WxH] --attempt-id UUID --basis HASH --execution-only [--select-if-unchanged --selection-version VERSION] | canvas folder batch-preview DIR --episode ID --clips ID,... --model ID [--size WxH] [--select-if-unchanged] | canvas folder batch-run DIR --plan FILE --execution-only | canvas folder history DIR --episode ID --clip ID | canvas folder capture|reclaim|close-unsubmitted DIR --episode ID --clip ID --attempt-id UUID | canvas folder adopt DIR --episode ID --clip ID --take ID (--selection-version VERSION | --basis LEGACY_HASH) | canvas folder record-local DIR --episode ID --clip ID | canvas refs usage DIR --asset ID | canvas refs preview DIR --asset ID --look ID [--episode ID] | canvas refs apply DIR --plan FILE --edit-only | canvas refs compile DIR --episode ID --clip ID | canvas refs episode-preview --episode ID --subject ID --from KEY --to KEY | canvas refs episode-apply --plan FILE --edit-only | canvas media fetch --storage-key KEY --sha256 HASH --out FILE | canvas project find --title TEXT [--page N] | canvas project inspect --drama ID | canvas project checkout --drama ID --dir DIR [--episodes ID,...] | canvas episode deliver --drama ID --episode ID --operation-id UUID [--execution-only] | canvas episode progress|watch --drama ID --episode ID [--operation-id UUID] | canvas episode split-preview --episode ID --after N,N [--titles TITLE|TITLE|TITLE] | canvas episode split --plan FILE --operation-id ID | canvas episode inherit-preview --episode ID --source-episode ID --source-version N | canvas episode inherit --plan FILE --operation-id ID | canvas episode handoff --episode ID (--preview | --history | --zip FILE | --out FILE|DIR) [--compare MANIFEST | --baseline ID] [--revision HASH] [--allow-stale] [--allow-incomplete] [--no-captions] [--include-storyboard] [--include-review-report] [--include-final-preview] | canvas episode render --episode ID | canvas episode inspect --episode ID | canvas episode checkout --episode ID --dir DIR | canvas episode write-storyboard --episode ID --input FILE | canvas diff DIR | canvas apply DIR --edit-only [--agent-authored] | canvas episode preflight --episode ID | canvas episode run --episode ID --run-id ID --revision N --targets segment:ID,... [--execution-only] | canvas episode reconcile-media --episode ID [--details] | canvas episode results|review --episode ID | canvas episode inspect-visual --episode ID --target ID --basis HASH --model MODEL | canvas episode record-review --episode ID --target ID --basis HASH --decision STATUS --note TEXT --operation-id ID | canvas episode repair-edit --episode ID --target ID --basis HASH --prompt-file FILE --operation-id ID | canvas episode repair --drama ID --episode ID --target ID --basis HASH [--edit-operation-id ID] | canvas episode submission --episode ID --target ID | canvas run status|watch|pause|resume --episode ID --run-id ID";
function parse(args:string[]) {
    const position:string[]=[], flags:Record<string,string|boolean>=Object.create(null);
    for(let i=0;i<args.length;i++){
        const v=args[i];
        if(!v.startsWith("--")){position.push(v);continue;}
        if(Object.hasOwn(flags,v))throw new Error("Repeated flag: "+v);
        if(["--offline","--edit-only","--details","--agent-authored","--execution-only","--select-if-unchanged","--use-saved-model","--preview","--history","--allow-stale","--allow-incomplete","--no-captions","--include-storyboard","--include-review-report","--include-final-preview","--issues"].includes(v))flags[v]=true;
        else {const value=args[++i];if(!value||value.startsWith("--"))throw new Error("Missing "+v);flags[v]=value;}
    }
    return {position,flags};
}
export async function runCanvasCli(args:string[]) {
    if(args.length===0||args[0]==="--help"||args[0]==="-h")return {usage};
    const {position,flags}=parse(args);
    const flag=(key:string)=>{const val=flags[key];if(typeof val!=="string"||!val.trim())throw new Error("Missing "+key);return val;};
    const allowed=(keys:string[],length:number)=>{if(position.length!==length||Object.keys(flags).some(key=>!keys.includes(key)))throw new Error(usage);};
    if(position[0]==="capabilities"){
        if(position.length===2&&!Object.keys(flags).length){
            const project=readFolderProject(position[1]);
            return {projectMode:"folder",projectId:project.project.id,episodes:project.project.episodes,capabilities:{
                batchSceneReplace:{supported:true,scope:"one narrative scene per atomic file transaction",preview:"refs scene-preview",apply:"refs scene-apply"},
                batchCharacterLook:{supported:true,preview:"refs preview",apply:"refs apply"},referenceAudit:{supported:true,command:"refs audit DIR"},
                projectInspect:{supported:true,command:"project inspect DIR",modes:["--episode ID","--asset ID","--issues"]},
                doctor:{supported:true,command:"project doctor DIR",readOnly:true},
                directingRules:{supported:true,readOnly:true,inspect:"rules inspect DIR --episode ID",budget:"storyboard budget DIR --episode ID",audit:"storyboard audit DIR --episode ID [--clips ID,...]",context:"storyboard context DIR --episode ID [--clips ID,...]"},
                incrementalPlan:{supported:true,command:"generate plan DIR --episode ID",readOnly:true,mediaSubmitted:false},
                referenceExplain:{supported:true,command:"refs explain DIR --episode ID --clip ID"},
                referenceControl:{supported:true,compare:"refs compare DIR --asset ID --look ID",pin:"refs pin DIR --episode ID --clip ID --asset ID --look ID",inherit:"refs inherit DIR --episode ID --clip ID --asset ID"},
                batchEdit:{supported:true,preview:"edit preview DIR --plan FILE",apply:"edit apply DIR --plan FILE --edit-only",verify:"edit verify DIR"},
                editHistory:{checkpoint:"edit-history checkpoint DIR",list:"edit-history list DIR",diff:"edit-history diff DIR --snapshot ID",restorePreview:"edit-history restore-preview DIR --snapshot ID --episode ID",restoreApply:"edit-history restore-apply DIR --plan FILE --edit-only"},offlineEdit:true,executionOnly:"fixed-workflow selected Clips on local Backend",delivery:"folder handoff (measured video ZIP and verified authored timing captions)",multiFileAtomicEdit:true,mediaSubmitted:false},operationIndex:"docs/agent-operations/index.md"};
        }
        if(position.length!==1||Object.keys(flags).some(k=>k!=="--episode"))throw Error(usage);
        // This is a CLI capability catalog, not a test of a remote server.
        // No Backend request is made without an explicit episode.
        const modes={database:{batchSceneReplace:{supported:true,scope:"one episode",preview:"refs episode-scene-preview",apply:"refs episode-scene-apply"},
            batchCharacterLook:{supported:true,preview:"refs episode-preview",apply:"refs episode-apply"},referenceAudit:{supported:true,command:"refs audit"},referenceRepair:{supported:true,preview:"refs repair-preview",apply:"refs repair-apply",editOnly:true},semanticReview:{supported:true,context:"refs review-context",apply:"refs review-apply",editOnly:true},projectDiscovery:"project find --title TEXT",
            offlineEdit:false,executionOnly:true,mediaSubmitted:false},
            folder:{batchSceneReplace:{supported:true,scope:"one narrative scene per atomic file transaction",preview:"refs scene-preview",apply:"refs scene-apply"},
            batchCharacterLook:{supported:true,preview:"refs preview",apply:"refs apply"},referenceAudit:{supported:true,command:"refs audit DIR"},projectInspect:{supported:true,command:"project inspect DIR"},doctor:{supported:true,command:"project doctor DIR"},incrementalPlan:{supported:true,command:"generate plan DIR --episode ID"},referenceExplain:{supported:true,command:"refs explain DIR --episode ID --clip ID"},referenceControl:{supported:true,compare:"refs compare DIR --asset ID --look ID",pin:"refs pin DIR --episode ID --clip ID --asset ID --look ID",inherit:"refs inherit DIR --episode ID --clip ID --asset ID"},batchEdit:{supported:true,preview:"edit preview DIR --plan FILE",apply:"edit apply DIR --plan FILE --edit-only"},editHistory:{checkpoint:"edit-history checkpoint DIR",list:"edit-history list DIR",diff:"edit-history diff DIR --snapshot ID",restorePreview:"edit-history restore-preview DIR --snapshot ID --episode ID",restoreApply:"edit-history restore-apply DIR --plan FILE --edit-only"},offlineEdit:true,executionOnly:"fixed-workflow selected Clips on local Backend",delivery:"folder handoff (measured video ZIP and verified authored timing captions)",multiFileAtomicEdit:true,mediaSubmitted:false}};
        if(!flags["--episode"])return {projectMode:"unspecified",modes,operationIndex:"docs/agent-operations/index.md"};
        const api=createBackendClient(process.env.INFINITE_CANVAS_BACKEND_URL || "http://127.0.0.1:"+(Number(process.env.INFINITE_CANVAS_BACKEND_PORT)||17370));
        const snapshot=await inspectEpisode(api,{kind:"episode",id:flag("--episode")});
        if(snapshot.owner.kind!=="episode"||snapshot.owner.id!==flag("--episode"))throw Error("Episode identity mismatch");
        return {projectMode:"database",episodeId:snapshot.owner.id,capabilities:modes.database,operationIndex:"docs/agent-operations/index.md"};
    }
    // Offline folder commands return before reading Backend configuration/token
    // or constructing an HTTP client. Existing checkout/apply remain unchanged.
    if(position[0]==="refs"&&!["episode-preview","episode-apply","episode-scene-preview","episode-scene-apply","repair-preview","repair-apply","review-context","review-apply"].includes(position[1])&&!(position[1]==="audit"&&position.length===2)||position[0]==="project"&&(["init","validate","continuity","doctor","media-usage","gc-preview"].includes(position[1])||position[1]==="inspect"&&position.length===3&&!position[2].startsWith("--"))||position[0]==="edit"||position[0]==="edit-history"||position[0]==="structure"||position[0]==="generate"||position[0]==="rules"||position[0]==="storyboard"){
        return runFolderCli(position,flags);
    }
    const api=createBackendClient(process.env.INFINITE_CANVAS_BACKEND_URL || "http://127.0.0.1:"+(Number(process.env.INFINITE_CANVAS_BACKEND_PORT)||17370));
    if(position[0]==="production"){
        const command=position[1],keysByCommand:Record<string,string[]>={preview:["--episodes","--episode","--clips","--model","--size"],start:["--plan","--execution-only"],status:["--plan-id"],pause:["--plan-id"],resume:["--plan-id"],cancel:["--plan-id"]};
        if(!Object.hasOwn(keysByCommand,command))throw Error(usage);
        allowed(keysByCommand[command],3);
        const backend=new URL(api.backendUrl);
        if(!["127.0.0.1","localhost","[::1]"].includes(backend.hostname)||!["http:","https:"].includes(backend.protocol))throw Error("Folder unattended production requires the local Backend");
        let body:unknown;
        if(command==="preview"){
            const project=readFolderProject(position[2]),whole=!!flags["--episodes"];
            if(whole&&(flags["--episode"]||flags["--clips"])||!whole&&(!flags["--episode"]||!flags["--clips"]))throw Error("Select explicit episodes or one episode and exact clip IDs");
            const episodeIds=whole?flag("--episodes").split(","):[flag("--episode")];
            if(new Set(episodeIds).size!==episodeIds.length||episodeIds.some(id=>!Object.hasOwn(project.episodes,id)))throw Error("Select distinct stable folder episode IDs from project inspect");
            const targets=episodeIds.flatMap(episodeId=>project.episodes[episodeId].scenes.flatMap(sceneId=>project.episodes[episodeId].sceneRecords[sceneId].clips.map(clip=>({episodeId,clipId:clip.id}))));
            if(!whole){const clips=flag("--clips").split(",");if(new Set(clips).size!==clips.length||clips.some(id=>!targets.some(t=>t.clipId===id)))throw Error("Select distinct existing stable clip IDs");for(let i=targets.length-1;i>=0;i--)if(!clips.includes(targets[i].clipId))targets.splice(i,1);}
            body={targets,skipCurrentSelected:true,...(flags["--model"]?{model:flag("--model")}:{ }),...(flags["--size"]?{size:flag("--size")}:{})};
        }else if(command==="start"){
            if(flags["--execution-only"]!==true)throw Error("Explicit --execution-only is required to start production");
            const reviewed=JSON.parse(readFileSync(flag("--plan"),"utf8"));body=reviewed.planId?reviewed:reviewed.plan??reviewed;
        }else if(command!=="status")body={planId:flag("--plan-id"),action:command};
        const directory=resolvePath(position[2]);
        if(command==="status")return api.post("/folder-projects/production/status",{directory,...(flags["--plan-id"]?{planId:flag("--plan-id")}:{})});
        if(!["preview","start"].includes(command))return api.post("/folder-projects/production/control",{directory,...body as object});
        const opened=await api.post<{sessionId:string}>("/folder-projects/open",{directory});
        return api.post("/folder-projects/"+encodeURIComponent(opened.sessionId)+"/production/"+command,body);
    }
    if(position[0]==="folder"){
        const command=position[1];
        if(["migrate-preview","migrate-copy","migrate-verify"].includes(command)){
            allowed(command==="migrate-verify"?[]:command==="migrate-copy"?["--drama","--episodes","--basis"]:["--drama","--episodes"],3);
            const backend=new URL(api.backendUrl);
            if(!["127.0.0.1","localhost","[::1]"].includes(backend.hostname)||!["http:","https:"].includes(backend.protocol))throw Error("Folder migration requires the local Backend");
            const directory=resolvePath(position[2]);
            if(command==="migrate-verify")return api.post("/folder-projects/migration/verify",{directory});
            const source={dramaId:flag("--drama"),...(flags["--episodes"]?{episodeIds:flag("--episodes").split(",")}:{})};
            if(command==="migrate-preview")return api.post("/folder-projects/migration/preview",source);
            return api.post("/folder-projects/migration/copy",{...source,directory,expectedHash:flag("--basis")});
        }

        if(command==="handoff"){
            allowed(["--episode","--preview","--zip","--revision","--allow-stale"],3);
            const backend=new URL(api.backendUrl);
            if(!["127.0.0.1","localhost","[::1]"].includes(backend.hostname)||!["http:","https:"].includes(backend.protocol))throw Error("Folder delivery requires the local Backend");
            const opened=await api.post<{sessionId:string}>("/folder-projects/open",{directory:resolvePath(position[2])});
            return folderHandoff(api,opened.sessionId,{episodeId:flag("--episode"),preview:flags["--preview"]===true,
                zipFile:flags["--zip"]?flag("--zip"):undefined,revision:flags["--revision"]?flag("--revision"):undefined,allowHistorical:flags["--allow-stale"]===true});
        }
        if(command==="batch-preview"||command==="batch-run"){
            allowed(command==="batch-preview"?["--episode","--clips","--model","--size","--select-if-unchanged"]:["--plan","--execution-only"],3);
            const backend=new URL(api.backendUrl);
            if(!["127.0.0.1","localhost","[::1]"].includes(backend.hostname)||!["http:","https:"].includes(backend.protocol))throw Error("Folder execution requires the local Backend");
            let input:unknown;
            if(command==="batch-preview")input={episodeId:flag("--episode"),clipIds:flag("--clips").split(","),...(flags["--model"]?{model:flag("--model")}:{ }),...(flags["--size"]?{size:flag("--size")}:{}) ,...(flags["--select-if-unchanged"]?{selectIfUnchanged:true}:{})};
            else{
                if(flags["--execution-only"]!==true)throw Error("Explicit --execution-only is required");
                const raw=JSON.parse(readFileSync(flag("--plan"),"utf8"));
                input=raw.plan??raw;
            }
            const opened=await api.post<{sessionId:string}>("/folder-projects/open",{directory:resolvePath(position[2])});
            return api.post("/folder-projects/"+encodeURIComponent(opened.sessionId)+"/"+command,input);
        }
        const targetFlags=["--episode","--clip"];
        const flagsByCommand:Record<string,string[]>={models:[],history:targetFlags,preview:[...targetFlags,"--model","--size"],
            run:[...targetFlags,"--model","--use-saved-model","--size","--attempt-id","--basis","--execution-only","--select-if-unchanged","--selection-version"],
            capture:[...targetFlags,"--attempt-id"],reclaim:[...targetFlags,"--attempt-id"],"close-unsubmitted":[...targetFlags,"--attempt-id"],
            adopt:[...targetFlags,"--take","--basis","--selection-version"],"record-local":targetFlags};
        if(!Object.hasOwn(flagsByCommand,command))throw Error(usage);
        allowed(flagsByCommand[command],3);
        const backend=new URL(api.backendUrl);
        if(!["127.0.0.1","localhost","[::1]"].includes(backend.hostname)||!["http:","https:"].includes(backend.protocol))throw Error("Folder execution requires the local Backend");
        const target=command==="models"?undefined:{episodeId:flag("--episode"),clipId:flag("--clip")};
        let input:Record<string,unknown>|undefined=target;
        if(command==="preview"||command==="run")input={...target,...(command==="run"||flags["--model"]?{model:flag("--model")}:{ }),...(flags["--use-saved-model"]?{useSavedModel:true}:{ }),...(flags["--size"]?{size:flag("--size")}:{})};
        if(command==="run"){if(flags["--execution-only"]!==true)throw Error("Explicit --execution-only is required");if(Boolean(flags["--select-if-unchanged"])!==Boolean(flags["--selection-version"]))throw Error("Conditional adoption requires both --select-if-unchanged and the reviewed --selection-version");input={...input,attemptId:flag("--attempt-id"),expectedHash:flag("--basis"),...(flags["--select-if-unchanged"]?{selectIfUnchanged:{selectionVersion:flag("--selection-version")}}:{})};}
        if(command==="capture"||command==="reclaim"||command==="close-unsubmitted")input={...target,attemptId:flag("--attempt-id")};
        if(command==="adopt"){
            const version=flags["--selection-version"],legacy=flags["--basis"];
            if(Boolean(version)===Boolean(legacy))throw Error("Use exactly one selection basis: --selection-version (preferred) or --basis (legacy whole-file hash)");
            input={...target,takeId:flag("--take"),...(version?{selectionVersion:flag("--selection-version")}:{selectionHash:flag("--basis")})};
        }
        const opened=await api.post<{sessionId:string}>("/folder-projects/open",{directory:resolvePath(position[2])});
        const base="/folder-projects/"+encodeURIComponent(opened.sessionId)+"/";
        if(command==="models")return api.get(base+"models");
        if(command==="history")return api.get(base+"history?"+new URLSearchParams(target!));
        return api.post(base+(command==="record-local"?"local-take":command),input);
    }
    if(position[0]==="refs"&&position[1]==="review-context"){
        allowed(["--episode","--clips"],2);
        return readEpisodeReferenceReview(api,flag("--episode"),flags["--clips"]?flag("--clips").split(","):undefined);
    }
    if(position[0]==="refs"&&position[1]==="review-apply"){
        allowed(["--episode","--plan","--edit-only"],2);
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        return applyEpisodeReferenceReview(api,flag("--episode"),JSON.parse(readFileSync(flag("--plan"),"utf8")));
    }
    if(position[0]==="refs"&&position[1]==="repair-preview"){
        allowed(["--episode","--clips"],2);
        return api.post("/drama/episodes/"+encodeURIComponent(flag("--episode"))+"/production/reference-repair/preview",flags["--clips"]?{targetIds:flag("--clips").split(",")}:{});
    }
    if(position[0]==="refs"&&position[1]==="repair-apply"){
        allowed(["--plan","--edit-only"],2);
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        const raw=JSON.parse(readFileSync(flag("--plan"),"utf8"));const plan=raw.plan??raw;
        if(typeof plan?.episodeId!=="string"||!plan.episodeId||!Array.isArray(plan.targets)||!plan.targets.length)throw Error("Expected a reviewed reference repair plan");
        return api.post("/drama/episodes/"+encodeURIComponent(plan.episodeId)+"/production/reference-repair/apply",{editOnly:true,plan});
    }
    if(position[0]==="refs"&&position[1]==="episode-preview"){
        allowed(["--episode","--subject","--from","--to"],2);
        return previewEpisodeReferenceBatch(api,{episodeId:flag("--episode"),subjectId:flag("--subject"),fromStorageKey:flag("--from"),toStorageKey:flag("--to")});
    }
    if(position[0]==="refs"&&position[1]==="episode-apply"){
        allowed(["--plan","--edit-only"],2);
        if(flags["--edit-only"]!==true)throw new Error("Explicit --edit-only is required");
        return applyEpisodeReferenceBatch(api,JSON.parse(readFileSync(flag("--plan"),"utf8")));
    }
    if(position[0]==="refs"&&position[1]==="episode-scene-preview"){
        allowed(["--episode","--asset","--binding","--clips"],2);
        return previewEpisodeSceneReferenceBatch(api,flag("--episode"),{assetId:flag("--asset"),
            ...(flags["--binding"]?{pictureBindingId:flag("--binding")}:{}) ,...(flags["--clips"]?{targetIds:flag("--clips").split(",")}:{})});
    }
    if(position[0]==="refs"&&position[1]==="episode-scene-apply"){
        allowed(["--plan","--edit-only"],2);
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        return applyEpisodeSceneReferenceBatch(api,JSON.parse(readFileSync(flag("--plan"),"utf8")));
    }
    if(position[0]==="refs"&&position[1]==="audit"){
        allowed(["--episode","--details","--clips"],2);
        return auditEpisodeReferences(api,flag("--episode"),flags["--details"]===true,flags["--clips"]?flag("--clips").split(","):undefined);
    }
    const owner=()=>({kind:"episode" as const,id:flag("--episode")});
    if(position[0]==="media"&&position[1]==="fetch"){allowed(["--storage-key","--sha256","--out"],2);return fetchWorkspaceMedia(api,flag("--storage-key"),flag("--sha256"),flag("--out"));}
    if(position[0]==="diff"){allowed([],2);return diffEpisode(position[1]);}
    if(position[0]==="apply"){allowed(["--edit-only","--agent-authored"],2);if(flags["--edit-only"]!==true)throw new Error("Explicit --edit-only is required");return applyEpisode(api,position[1],flags["--agent-authored"]===true);}
    if(position[0]==="project"&&position[1]==="checkout"){
        allowed(["--drama","--dir","--episodes"],2);
        const episodeIds=flags["--episodes"]?flag("--episodes").split(",").map(id=>id.trim()):undefined;
        if(episodeIds?.some(id=>!id))throw new Error("Invalid episode IDs");
        return checkoutProject(api,flag("--drama"),flag("--dir"),episodeIds);
    }
    if(position[0]==="project"&&position[1]==="find"){
        allowed(["--title","--page"],2);
        const title=flag("--title").trim(),page=flags["--page"]?Number(flag("--page")):1;
        if(!Number.isSafeInteger(page)||page<1||page>1_000_000||title.length>100)throw Error("Invalid project discovery title or page");
        return api.searchDramaEpisodes(title,page,100);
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
        if(position[1]==="split-preview"){
            allowed(["--episode","--after","--titles"],2);
            const episodeId=owner().id;
            const numbers=flag("--after").split(",").map(value=>{if(!/^\d+$/.test(value.trim()))throw new Error("Invalid split cut number");return Number(value);});
            if(numbers.some((n,i)=>!Number.isSafeInteger(n)||n<1||(i>0&&n<=numbers[i-1])))throw new Error("Split cuts must be positive, strictly increasing Clip numbers");
            const clipIds:Record<number,string>={};let cursor:string|null=null;
            do {
                const query=new URLSearchParams({view:"numbering",snapshot:"draft",pageSize:"50",...(cursor?{cursor}:{})});
                const result:{production:{numbering:{items:Array<{clipNumber:number;segmentId:string}>;nextCursor:string|null;total:number}}}=await api.get("/drama/episodes/"+encodeURIComponent(episodeId)+"/production?"+query);
                for(const item of result.production.numbering.items){if(clipIds[item.clipNumber])throw new Error("Ambiguous Clip number");clipIds[item.clipNumber]=item.segmentId;}
                cursor=result.production.numbering.nextCursor;
            }while(cursor);
            const count=Object.keys(clipIds).length;
            if(numbers.some(n=>n>=count||!clipIds[n]))throw new Error("Split cuts must be before the last Clip");
            const titles=flags["--titles"]?flag("--titles").split("|").map(title=>title.trim()):undefined;
            if(titles&&(titles.length!==numbers.length+1||titles.some(title=>!title)))throw new Error("Provide one title for each split group");
            const input={afterTargetIds:numbers.map(n=>clipIds[n]),...(titles?{titles}:{})};
            const preview=await api.post("/drama/episodes/"+encodeURIComponent(episodeId)+"/production/split-preview",input);
            return {kind:"episode-split-plan",episodeId,input,preview};
        }
        if(position[1]==="inherit-preview"){
            allowed(["--episode","--source-episode","--source-version"],2);
            const episodeId=owner().id, sourceVersion=Number(flag("--source-version"));
            if(!Number.isSafeInteger(sourceVersion)||sourceVersion<1)throw new Error("Invalid source version");
            const input={sourceEpisodeId:flag("--source-episode"),sourceVersion};
            const preview=await api.post("/drama/episodes/"+encodeURIComponent(episodeId)+"/production/media-inheritance/preview",input);
            return {kind:"episode-inheritance-plan",episodeId,input,preview};
        }
        if(position[1]==="split"||position[1]==="inherit"){
            allowed(["--plan","--operation-id"],2);
            const split=position[1]==="split", plan=JSON.parse(readFileSync(flag("--plan"),"utf8"));
            if(plan?.kind!==(split?"episode-split-plan":"episode-inheritance-plan")||typeof plan.episodeId!=="string"||!plan.episodeId||!plan.input||typeof plan.input!=="object")throw new Error("Invalid episode plan; run the matching preview command first");
            const preview=plan.preview?.preview??plan.preview;
            if(typeof preview?.planHash!=="string"||!/^[a-f0-9]{64}$/i.test(preview.planHash))throw new Error("Missing reviewed plan hash");
            if(split?(preview.sourceEpisodeId!==plan.episodeId||preview.blockedIssues?.length):(preview.destinationEpisodeId!==plan.episodeId||preview.blockedCount>0))throw new Error("The reviewed plan is blocked or has a mismatched episode");
            const input=split?{afterTargetIds:plan.input.afterTargetIds,titles:plan.input.titles}:{sourceEpisodeId:plan.input.sourceEpisodeId,sourceVersion:plan.input.sourceVersion};
            return api.post("/drama/episodes/"+encodeURIComponent(plan.episodeId)+"/production/"+(split?"split":"media-inheritance/apply"),{...input,expectedPlanHash:preview.planHash,operationId:flag("--operation-id")});
        }
        if(position[1]==="deliver"){
            allowed(["--drama","--episode","--operation-id","--model","--resolution","--aspect-ratio","--execution-only"],2);
            const delivery=deliverySchema.parse({operationId:flag("--operation-id"),...(flags["--execution-only"]?{executionOnly:true}:{}),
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
        if(position[1]==="handoff"){
            allowed(["--episode","--preview","--history","--compare","--baseline","--zip","--out","--revision","--allow-stale","--allow-incomplete","--no-captions","--include-storyboard","--include-review-report","--include-final-preview"],2);
            const optional=(key:string)=>flags[key]===undefined?undefined:flag(key);
            return episodeHandoff(api,{episodeId:owner().id,preview:flags["--preview"]===true,history:flags["--history"]===true,
                compareFile:optional("--compare"),baselineId:optional("--baseline"),zipFile:optional("--zip"),outFile:optional("--out"),revision:optional("--revision"),
                allowStale:flags["--allow-stale"]===true,allowIncomplete:flags["--allow-incomplete"]===true,captions:flags["--no-captions"]!==true,
                includeStoryboard:flags["--include-storyboard"]===true,includeReviewReport:flags["--include-review-report"]===true,includeFinalPreview:flags["--include-final-preview"]===true});
        }
        if(position[1]==="render"){
            allowed(["--episode"],2);
            // Reuse the existing composition service. No new video generation,
            // no forced recompose, and no automatic retry on an unknown result.
            return api.post("/drama/episodes/"+encodeURIComponent(owner().id)+"/final/recompose",{force:false});
        }
        if(position[1]==="inspect"){allowed(["--episode"],2);return inspectEpisode(api,owner());}
        if(position[1]==="checkout"){allowed(["--episode","--dir"],2);return checkoutEpisode(api,owner(),flag("--dir"));}
        if(position[1]==="write-storyboard"){
            allowed(["--episode","--input"],2);
            const input=JSON.parse(readFileSync(flag("--input"),"utf8"));
            if(!input||typeof input!=="object"||Array.isArray(input)||Object.hasOwn(input,"kind")||Object.hasOwn(input,"id"))
                throw new Error("Storyboard file cannot override the episode owner");
            return executeProductionTool(api,"production_write_storyboard",{...input,...owner(),timingPolicy:"authored"});
        }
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
            allowed(["--episode","--run-id","--revision","--targets","--execution-only"],2);
            const runId=flag("--run-id"),expectedRevision=Number(flag("--revision")),targets=flag("--targets").split(",");
            if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0||targets.some(t=>!t.trim()))throw new Error("Invalid revision or targets");
            return executeProductionTool(api,"production_start_run",{...owner(),runId,idempotencyKey:runId,expectedRevision,targets,inputBasis:"canvas",scope:"selected",...(flags["--execution-only"]?{executionOnly:true}:{})});
        }
        if(position[1]==="reconcile-media"){
            allowed(["--episode","--details"],2);
            return api.get("/drama/episodes/"+encodeURIComponent(owner().id)+"/production/media-reconciliation"+(flags["--details"]?"?detail=true":""));
        }
        if(position[1]==="results"){
            allowed(["--episode"],2);
            const snapshot=await inspectEpisode(api,owner());
            const finalInputSummary=episodeFinalInputSummary(snapshot.finalResource,snapshot.clips.map(clip=>({
                targetId:clip.targetId,nodeId:clip.nodeId,segmentId:clip.segmentId,duration:clip.duration,
                actualDuration:typeof clip.selectedResult?.durationMs==="number"?clip.selectedResult.durationMs/1000:undefined,
                storageKey:clip.selectedResult?.storageKey,generationLogId:clip.selectedResult?.generationLogId,inputOutdated:clip.selectedResult?.inputOutdated,
                takeVersion:clip.selectedResult?.takeVersion,takeSha256:clip.selectedResult?.takeSha256,provenance:clip.selectedResult?.provenance,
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
type WatchApi=Pick<BackendClient,"get"|"post"|"streamEvents">;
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
        if(result.run.runId!==input.runId || result.run.episodeId!==input.id)throw new Error("The requested run no longer matches the original episode and run ID");
        return {result,identity:result.run,stop:["succeeded","failed","retired","cancelled","paused","awaiting_review"].includes(result.run.status)};
    },event=>event.type==="drama-production.updated"&&event.entityId===input.id&&event.payload?.runId===input.runId,onUpdate);
}
/** One subscription, one initial snapshot, then refresh only for matching
 * events. Shared by selected batch and full episode delivery. */
async function watchEvents<T>(api:WatchApi,read:()=>Promise<{result:T;identity:unknown;stop:boolean}>,matches:(event:any)=>boolean,onUpdate:(receipt:unknown)=>void){
    let last="",cursor:string|undefined,failures=0;
    const reconcile=async()=>{
        const result=await read(),key=JSON.stringify(result.identity);
        if(key!==last){last=key;onUpdate(result.result);}
        return result;
    };
    // Only transport failures are retryable. A replaced operation, auth failure,
    // or invalid receipt must be surfaced; watching never submits a task.
    const transient=(error:unknown)=>error instanceof BackendClientError
        ? error.kind==="network"||error.kind==="timeout"||[502,503,504].includes(error.status??0)
        : error instanceof TypeError && /terminated|fetch failed|network/i.test(error.message);
    while(true){
        const controller=new AbortController();
        let synced=false;
        const stream=api.streamEvents(controller.signal,cursor);
        try{
            for await(const event of stream){
                if(typeof event.id==="string"&&event.id)cursor=event.id;
                // Replay precedes sync on reconnect. One fresh snapshot covers it,
                // including events lost while the process or connection was down.
                if(!synced&&event.type!=="events.sync")continue;
                if(event.type==="events.sync"){
                    synced=true;
                    const current=await reconcile();if(current.stop)return current.result;
                }else if(matches(event)){
                    const current=await reconcile();if(current.stop)return current.result;
                    failures=0;
                }
            }
        }catch(error){if(!transient(error))throw error;}
        finally{controller.abort();await stream.return(undefined).catch(()=>{});}
        // Bounded reconnects, not snapshot polling. Successful matching events
        // reset the budget; immediate disconnect/reload loops cannot run forever.
        if(++failures>5)throw new Error("Event stream disconnected; reconnect with the same run ID");
        await new Promise(resolve=>setTimeout(resolve,Math.min(250*2**(failures-1),4000)));
    }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
    runCanvasCli(process.argv.slice(2)).then(value=>console.log(JSON.stringify(value,null,2))).catch(error=>{
        const data=error instanceof FolderValidationError?{code:"FOLDER_INVALID",diagnostics:error.issues}:error instanceof FolderEditConflict?{code:"FOLDER_EDIT_CONFLICT",paths:error.paths}:error instanceof BackendClientError?{code:error.code,status:error.status,diagnostics:error.diagnostics,nextActions:error.nextActions}: {};
        console.error(JSON.stringify({ok:false,error:error instanceof Error?error.message:String(error),...data}));process.exitCode=1;
    });
}

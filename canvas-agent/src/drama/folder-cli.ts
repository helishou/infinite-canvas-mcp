import {resolveDirectingRules} from "./directing-rules.js";
import {auditFolderRhythm} from "./folder-rhythm-audit.js";
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import {folderContinuity} from "./folder-continuity.js";
import { canonicalProduction } from "./production-canonical.js";
import { folderAssetRelativePath, initFolderProject, readFolderProject, resolveFolderPath, FolderValidationError } from "./folder-project.js";
import { auditFolderReferences, compileFolderPrompt, folderReferenceUsage, previewFolderLook, previewFolderScene, validateFolderReferences } from "./folder-references.js";
import { doctorFolderProject } from "./folder-doctor.js";
import { runFolderGeneratePlan } from "./folder-generate-plan.js";
import { explainFolderClipReferences, inspectFolderProject } from "./folder-inspect.js";
import { applyFolderEditPlan, buildFolderEditPlan, FolderEditConflict, verifyFolderEditReceipt,checkpointFolderEditSnapshot } from "./folder-transactions.js";
import { applyFolderReferenceControl, compareFolderLook, planFolderReferenceControl } from "./folder-reference-control.js";
import { previewFolderEditPlan, verifiedFolderEditPlan } from "./folder-edit-plan.js";
import {scanFolderMediaUsage} from "./folder-media-usage.js";
import {diffFolderEditSnapshot,listFolderEditSnapshots,previewFolderMissingRestore,applyFolderMissingRestore} from "./folder-edit-history.js";
import { previewFolderSplitClip,applyFolderSplitClip,previewFolderMergeClips,applyFolderMergeClips,previewFolderSplitShot,applyFolderSplitShot,previewFolderMoveClip,applyFolderMoveClip,previewFolderRetireClip,applyFolderRetireClip} from "./folder-structure.js";

/** The public plan file is editable, not a trusted authorization token. Only a
 * character/asset default transition derived by the resolver may be applied. */
function applyReferencePreview(root:string,raw:unknown) {
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new Error("Expected a reference preview JSON");
    const input=raw as Record<string,any>;
    if(typeof input.assetId!=="string"||typeof input.lookId!=="string"||
        input.episodeId!==undefined&&typeof input.episodeId!=="string"||!input.plan)
        throw new Error("Reference preview is invalid or blocked; run refs preview");
    const requested={assetId:input.assetId,lookId:input.lookId,...(input.episodeId===undefined?{}:{episodeId:input.episodeId})};
    const plan=buildFolderEditPlan(input.plan.inputs,input.plan.changes);
    if(plan.id!==input.plan.id||plan.changes.length!==input.plan.changes.length)throw new Error("Folder edit plan digest mismatch");
    const project=readFolderProject(root),asset=Object.hasOwn(project.assets,requested.assetId)?project.assets[requested.assetId]:undefined;
    if(!asset||!Object.hasOwn(asset.looks,requested.lookId))throw new Error("Asset or look no longer exists");
    const expectedPath=requested.episodeId===undefined?folderAssetRelativePath(asset)+"/asset.json":"episodes/"+requested.episodeId+"/episode.json";
    if(plan.changes.some(change=>change.path!==expectedPath))throw new Error("Reference plan may only change the selected default");
    const fresh=previewFolderLook(project,requested);
    if(!fresh.plan)throw new Error("Reference preview is blocked; resolve missing media first");
    if(fresh.plan.id===plan.id)return applyFolderEditPlan(root,plan);
    // A repeat is permitted only if the entire planned poststate matches and
    // the actual file is the requested default (never reapply a stale plan).
    if(plan.changes.length===1&&fresh.plan.changes.length===0){
        const change=plan.changes[0];
        if(readFileSync(resolveFolderPath(root,expectedPath),"utf8")===change.after){
            const after=JSON.parse(change.after);
            const current=requested.episodeId===undefined?after.defaultLook:after.defaults?.cast?.[requested.assetId]?.lookId;
            if(current===requested.lookId)return applyFolderEditPlan(root,plan);
        }
    }
    // Exact inputs reject stale or forged mutation content, even if a caller
    // recomputes a hash on a plan that also changes prose/identity/selection.
    throw new FolderEditConflict([...new Set([...Object.keys(project.inputHashes),...Object.keys(plan.inputs)])]
        .filter(file=>project.inputHashes[file]!==plan.inputs[file]).concat(
            canonicalProduction(fresh.plan.changes)!==canonicalProduction(plan.changes)?[expectedPath]:[]));
}

function applyScenePreview(root:string,raw:any){
    if(!raw||typeof raw!=="object"||!raw.plan||typeof raw.episodeId!=="string"||typeof raw.sceneId!=="string"||typeof raw.assetId!=="string"||
        raw.lookId!==undefined&&typeof raw.lookId!=="string"||!Array.isArray(raw.targetIds)||raw.targetIds.some((id:unknown)=>typeof id!=="string"))
        throw Error("Invalid or blocked scene preview");
    const requested={episodeId:raw.episodeId,sceneId:raw.sceneId,assetId:raw.assetId,lookId:raw.lookId,targetIds:raw.targetIds as string[]};
    const plan=buildFolderEditPlan(raw.plan.inputs,raw.plan.changes);
    if(plan.id!==raw.plan.id||plan.changes.length!==raw.plan.changes.length)throw Error("Folder edit plan digest mismatch");
    const project=readFolderProject(root),fresh=previewFolderScene(project,requested);
    if(!fresh.plan)throw Error("Scene preview is blocked; resolve missing media first");
    if(fresh.plan.id===plan.id)return applyFolderEditPlan(root,plan);
    // Exact replay only: constrain change to the selected scene path and use
    // the full poststate fingerprint check in the transaction writer.
    if(plan.changes.length===1&&fresh.plan.changes.length===0&&plan.changes[0].path===fresh.sourceFile&&
        readFileSync(resolveFolderPath(root,fresh.sourceFile),"utf8")===plan.changes[0].after)
        return applyFolderEditPlan(root,plan);
    throw new FolderEditConflict([...new Set([...Object.keys(project.inputHashes),...Object.keys(plan.inputs)])]
        .filter(file=>project.inputHashes[file]!==plan.inputs[file]).concat(fresh.sourceFile));
}

export function runFolderCli(position:string[],flags:Record<string,string|boolean>) {
    const fail=()=>{throw new Error("Invalid offline folder command or flags; see canvas --help");};
    if(position.length!==3)fail();
    const [group,command,root]=position;
    const allowed=(...keys:string[])=>{if(Object.keys(flags).some(k=>!keys.includes(k)))fail();};
    const flag=(key:string,required=true)=>{
        const v=flags[key];
        if(v===undefined&&!required)return undefined;
        if(typeof v!=="string"||!v.trim())throw new Error("Missing "+key);
        return v;
    };
    if(group==="rules"||group==="storyboard"){
        allowed("--episode","--clips");const p=readFolderProject(root),episodeId=flag("--episode")!,episode=p.episodes[episodeId];
        if(!episode)throw Error("Unknown folder episode");
        const effective=resolveDirectingRules(p.project.directingRules,episode.directingRules);
        if(group==="rules"&&command==="inspect"){if(flags["--clips"])fail();return {...effective,episodeId,mediaSubmitted:false};}
        if(group!=="storyboard"||!["budget","audit","context"].includes(command))fail();
        const clipIds=flag("--clips",false)?.split(",");
        const audit=auditFolderRhythm(p,episodeId,{settings:effective.settings,targetEpisodeSeconds:effective.rules.episodeSeconds,...(clipIds?{clipIds}:{})});
        if(command==="budget")return {effective,episodeId,metrics:audit.metrics,mediaSubmitted:false};
        if(command==="audit")return {...audit,effective};
        const clips=episode.scenes.flatMap(id=>episode.sceneRecords[id].clips).filter(c=>!clipIds||clipIds.includes(c.id));
        const shotIds=new Set(clips.flatMap(c=>c.shotIds));
        return {effective,episodeId,metrics:audit.metrics,findings:audit.findings,
            shots:episode.scenes.flatMap(id=>episode.sceneRecords[id].shots).filter(shot=>shotIds.has(shot.id)),
            clips:clips.map(clip=>({...clip,prompt:episode.prompts[clip.id]})),
            references:validateFolderReferences(p).filter(row=>row.episodeId===episodeId&&clips.some(clip=>clip.id===row.clipId)),
            mediaSubmitted:false};
    }
    if(group==="structure"){
        if(command==="merge-clips-preview"||command==="split-shot-preview"||command==="move-clip-preview"){
            allowed("--request");const request=JSON.parse(readFileSync(flag("--request")!,"utf8"));
            return command==="merge-clips-preview"?previewFolderMergeClips(root,request):command==="split-shot-preview"?previewFolderSplitShot(root,request):previewFolderMoveClip(root,request);
        }
        if(command==="merge-clips-apply"||command==="split-shot-apply"||command==="move-clip-apply"){
            allowed("--plan","--edit-only");if(flags["--edit-only"]!==true)throw Error("Structural edit requires --edit-only");
            const plan=JSON.parse(readFileSync(flag("--plan")!,"utf8"));
            return command==="merge-clips-apply"?applyFolderMergeClips(root,plan):command==="split-shot-apply"?applyFolderSplitShot(root,plan):applyFolderMoveClip(root,plan);
        }
        if(command==="split-clip-preview"){allowed("--request");return previewFolderSplitClip(root,JSON.parse(readFileSync(flag("--request")!,"utf8")));}
        if(command==="split-clip-apply"){
            allowed("--plan","--edit-only");
            if(flags["--edit-only"]!==true)throw Error("Structural edit requires --edit-only");
            return applyFolderSplitClip(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
        }
        if(command==="retire-clip-preview"){allowed("--request");return previewFolderRetireClip(root,JSON.parse(readFileSync(flag("--request")!,"utf8")));}
        if(command==="retire-clip-apply"){
            allowed("--plan","--edit-only");
            if(flags["--edit-only"]!==true)throw Error("Structural edit requires --edit-only");
            return applyFolderRetireClip(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
        }
        fail();
    }
    if(group==="edit-history"){
        if(command==="checkpoint"){
            allowed("--operator");
            return checkpointFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),flag("--operator",false));
        }
        if(command==="list"){allowed();return listFolderEditSnapshots(root);}
        if(command==="diff"){allowed("--snapshot");return diffFolderEditSnapshot(root,flag("--snapshot")!);}
        if(command==="restore-preview"){allowed("--snapshot","--episode");return previewFolderMissingRestore(root,flag("--snapshot")!,flag("--episode")!);}
        if(command==="restore-apply"){
            allowed("--plan","--edit-only");
            if(flags["--edit-only"]!==true)throw Error("Recovery requires --edit-only");
            return applyFolderMissingRestore(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
        }
        fail();
    }
    if(group==="project"&&(command==="media-usage"||command==="gc-preview")){allowed();return scanFolderMediaUsage(root);}
    if(group==="project"&&command==="init"){
        allowed("--title","--id");
        return initFolderProject(root,{title:flag("--title")!,id:flag("--id",false)});
    }
    if(group==="generate"&&command==="plan"){
        allowed("--episode","--clips");
        return runFolderGeneratePlan(root,flag("--episode")!,flag("--clips",false)?.split(","));
    }
    if(group==="project"&&command==="doctor"){
        allowed();
        return doctorFolderProject(root);
    }
    if(group==="project"&&command==="inspect"){
        allowed("--episode","--asset","--issues");
        return inspectFolderProject(readFolderProject(root),{episodeId:flag("--episode",false),assetId:flag("--asset",false),issuesOnly:flags["--issues"]===true});
    }
    if(group==="project"&&command==="continuity"){
        allowed("--episode");return folderContinuity(readFolderProject(root),flag("--episode")!);
    }
    if(group==="project"&&command==="validate"){
        allowed("--offline");
        if(flags["--offline"]!==true)throw new Error("Use --offline to explicitly validate the folder project");
        const project=readFolderProject(root),clips=validateFolderReferences(project);
        const issues=clips.flatMap(clip=>clip.issues.map(issue=>({...issue,path:clip.episodeId+"/"+clip.sceneId+"/"+clip.clipId})));
        if(issues.length)throw new FolderValidationError(issues);
        return {valid:true,projectId:project.project.id,episodes:project.project.episodes.length,assets:Object.keys(project.assets).length,
            clips:clips.length,warnings:clips.flatMap(clip=>clip.warnings.map(message=>({episodeId:clip.episodeId,clipId:clip.clipId,message}))),
            mediaSubmitted:false};
    }
    if(group==="refs"&&command==="usage"){
        allowed("--asset");return folderReferenceUsage(readFolderProject(root),flag("--asset")!);
    }
    if(group==="refs"&&command==="preview"){
        allowed("--asset","--look","--episode");
        return previewFolderLook(readFolderProject(root),{assetId:flag("--asset")!,lookId:flag("--look")!,episodeId:flag("--episode",false)});
    }
    if(group==="refs"&&command==="apply"){
        allowed("--plan","--edit-only");
        if(flags["--edit-only"]!==true)throw new Error("Explicit --edit-only is required");
        return applyReferencePreview(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
    }
    if(group==="refs"&&command==="scene-preview"){
        allowed("--episode","--scene","--asset","--look","--clips");
        return previewFolderScene(readFolderProject(root),{episodeId:flag("--episode")!,sceneId:flag("--scene")!,assetId:flag("--asset")!,
            lookId:flag("--look",false),targetIds:flag("--clips",false)?.split(",")});
    }
    if(group==="refs"&&command==="scene-apply"){
        allowed("--plan","--edit-only");
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        return applyScenePreview(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
    }
    if(group==="refs"&&command==="audit"){
        allowed("--episode","--details","--clips");
        return auditFolderReferences(readFolderProject(root),flag("--episode")!,flags["--details"]===true,flag("--clips",false)?.split(","));
    }
    if(group==="refs"&&command==="explain"){
        allowed("--episode","--clip");
        return explainFolderClipReferences(readFolderProject(root),flag("--episode")!,flag("--clip")!);
    }
    if(group==="refs"&&command==="compile"){
        allowed("--episode","--clip");
        return compileFolderPrompt(readFolderProject(root),flag("--episode")!,flag("--clip")!);
    }
    if(group==="refs"&&command==="compare"){
        allowed("--asset","--look","--episode");
        return compareFolderLook(readFolderProject(root,{includeSourceFiles:true}),{assetId:flag("--asset")!,lookId:flag("--look")!,episodeId:flag("--episode",false)});
    }
    if(group==="refs"&&command==="pin"||group==="refs"&&command==="inherit"){
        allowed("--episode","--clip","--asset","--look","--shot");
        const mode=command==="pin"?"pin":"inherit";
        const input={episodeId:flag("--episode")!,clipId:flag("--clip")!,assetId:flag("--asset")!,
            ...(mode==="pin"?{lookId:flag("--look")!}:{}),...(flags["--shot"]?{shotId:flag("--shot")}:{})};
        return planFolderReferenceControl(readFolderProject(root,{includeSourceFiles:true}),input,mode);
    }
    if(group==="refs"&&(command==="pin-apply"||command==="inherit-apply")){
        allowed("--plan","--edit-only");
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        const raw=JSON.parse(readFileSync(flag("--plan")!,"utf8"));
        return applyFolderReferenceControl(root,raw.query,command==="pin-apply"?"pin":"inherit",raw.plan??raw);
    }
    if(group==="edit"&&command==="preview"){
        allowed("--plan");
        return previewFolderEditPlan(root,JSON.parse(readFileSync(flag("--plan")!,"utf8")));
    }
    if(group==="edit"&&command==="apply"){
        allowed("--plan","--edit-only","--receipt");
        if(flags["--edit-only"]!==true)throw Error("Explicit --edit-only is required");
        const raw=JSON.parse(readFileSync(flag("--plan")!,"utf8"));
        const candidate=raw?.plan??raw;
        const journalId=typeof candidate?.id==="string"&&/^[a-f0-9]{64}$/.test(candidate.id)?candidate.id:"";
        const txDir=path.join(root,".canvas","transactions");
        const journalFile=journalId?path.join(txDir,"journal-"+journalId+".json"):"";
        const receiptFile=journalId?path.join(txDir,"receipt-"+journalId+".json"):"";
        // An interrupted multi-file commit resumes from its own journal; a
        // completed replay is recognized from its receipt. Both intentionally
        // skip re-previewing against a changed live prestate.
        const resumed=journalFile&&fs.existsSync(journalFile)||receiptFile&&fs.existsSync(receiptFile)&&verifyFolderEditReceipt(root,JSON.parse(readFileSync(receiptFile,"utf8"))).ok;
        const plan=resumed?candidate:verifiedFolderEditPlan(root,raw);
        const receiptPath=flag("--receipt",false)??path.join(root,".canvas","transactions","receipt-"+plan.id+".json");
        return {...applyFolderEditPlan(root,plan,receiptPath),receiptPath};
    }
    if(group==="edit"&&command==="verify"){
        allowed("--receipt");
        const explicit=flag("--receipt",false);
        const dir=path.join(root,".canvas","transactions");
        const candidates=fs.readdirSync(dir).filter(name=>/^receipt-[a-f0-9]{64}\.json$/.test(name))
            .map(name=>({name,time:fs.statSync(path.join(dir,name)).mtimeMs})).sort((a,b)=>b.time-a.time);
        const file=explicit??(candidates.length?path.join(dir,candidates[0].name):undefined);
        if(!file)throw Error("No edit receipt found");
        return verifyFolderEditReceipt(root,JSON.parse(readFileSync(file,"utf8")));
    }
    return fail();
}

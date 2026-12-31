import { readFileSync } from "node:fs";
import {folderContinuity} from "./folder-continuity.js";
import { canonicalProduction } from "./production-canonical.js";
import { folderAssetRelativePath, initFolderProject, readFolderProject, resolveFolderPath, FolderValidationError } from "./folder-project.js";
import { auditFolderReferences, compileFolderPrompt, folderReferenceUsage, previewFolderLook, previewFolderScene, validateFolderReferences } from "./folder-references.js";
import { applyFolderEditPlan, buildFolderEditPlan, FolderEditConflict } from "./folder-transactions.js";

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
    if(group==="project"&&command==="init"){
        allowed("--title","--id");
        return initFolderProject(root,{title:flag("--title")!,id:flag("--id",false)});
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
    if(group==="refs"&&command==="compile"){
        allowed("--episode","--clip");
        return compileFolderPrompt(readFolderProject(root),flag("--episode")!,flag("--clip")!);
    }
    return fail();
}

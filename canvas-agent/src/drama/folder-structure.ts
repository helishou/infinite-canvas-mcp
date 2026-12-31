import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {type FolderProject,type FolderClip,folderBoundarySchema,readFolderProject,hashFolderFile} from "./folder-project.js";
import {readFolderHistory,folderClipInput} from "./folder-execution.js";
import {renderFolderPromptTiming} from "./folder-prompt-timing.js";
import {canonicalProduction} from "./production-canonical.js";
import {applyFolderStructuralTransaction,type FolderStructuralTransaction,type FolderStructuralChange} from "./folder-transactions.js";

const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
const digest=(value:unknown)=>sha(canonicalProduction(value));
const id=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value);
const encode=(value:unknown)=>JSON.stringify(value,null,2)+"\n";
export type FolderSplitClipRequest={
    episodeId:string;clipId:string;afterShotId:string;
    firstClipId:string;secondClipId:string;firstPrompt:string;secondPrompt:string;
    boundaryReason:string;
    reviewAcknowledged?:true;
};
export type FolderSplitClipPlan=FolderStructuralTransaction&{version:1;kind:"split-clip";request:FolderSplitClipRequest;lineageHash:string;reviewRequired:string[];mediaSubmitted:false};
function checkedRequest(request:FolderSplitClipRequest):FolderSplitClipRequest{
    if(!request||![request.episodeId,request.clipId,request.afterShotId,request.firstClipId,request.secondClipId].every(id)||
        new Set([request.clipId,request.firstClipId,request.secondClipId].map(s=>s.toLowerCase())).size!==3||
        ![request.firstPrompt,request.secondPrompt,request.boundaryReason].every(s=>typeof s==="string"&&s.trim()&&Buffer.from(s).toString("utf8")===s))
        throw Error("Split requires explicit stable IDs, two authored prompts and an independent-cut reason");
    const {episodeId,clipId,afterShotId,firstClipId,secondClipId,firstPrompt,secondPrompt,boundaryReason,reviewAcknowledged}=request;
    return {episodeId,clipId,afterShotId,firstClipId,secondClipId,firstPrompt,secondPrompt,boundaryReason,...(reviewAcknowledged===true?{reviewAcknowledged:true as const}:{})};
}
function historyExists(root:string,episodeId:string,clipId:string){
    let current=path.resolve(root);
    for(const part of [".canvas","history",episodeId,clipId]){
        current=path.join(current,part);
        const stat=fs.lstatSync(current,{throwIfNoEntry:false});
        if(!stat)return false;
        if(stat.isSymbolicLink()||!stat.isDirectory())throw Error("Unsafe historical identity directory");
    }
    return true;
}
function buildSplit(root:string,project:FolderProject,request:FolderSplitClipRequest,allowPublished=false){
    const r=checkedRequest(request),ep=project.episodes[r.episodeId];
    if(!ep)throw Error("Unknown folder episode");
    const scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(clip=>clip.id===r.clipId)),clip=scene?.clips.find(c=>c.id===r.clipId);
    if(!scene||!clip)throw Error("Unknown folder Clip");
    const cut=clip.shotIds.indexOf(r.afterShotId)+1;
    if(cut<1||cut>=clip.shotIds.length)throw Error("Split must use an interior authored shot boundary");
    if(!project.sourceFiles)throw Error("Full authoring bytes required");
    const reviewRequired:string[]=[];
    const original=renderFolderPromptTiming(project,r.episodeId,r.clipId,ep.prompts[r.clipId]).text;
    const spoken=(text:string)=>[...text.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m=>m[0]);
    if(!spoken(original).length)reviewRequired.push("Original prompt has no explicit <d> blocks; verify preserved formal dialogue and narrative semantics");
    const opaque=Object.keys(clip).filter(k=>!["id","shotIds","cast","pictureOrder"].includes(k));
    if(opaque.length)reviewRequired.push("Opaque original Clip fields retained in lineage, not copied into successors: "+opaque.join(", "));
    const currentIds=Object.keys(ep.prompts).map(x=>x.toLowerCase());
    const base="episodes/"+r.episodeId,promptDir=path.join(root,base,"prompts");
    for(const candidate of [r.firstClipId,r.secondClipId]){
        if(currentIds.includes(candidate.toLowerCase())||!allowPublished&&fs.readdirSync(promptDir).some(n=>n.toLowerCase()===candidate.toLowerCase()+".md")||historyExists(root,r.episodeId,candidate))
            throw Error("New Clip identity is already used: "+candidate);
    }
    const history=readFolderHistory(project,r.episodeId,r.clipId);
    // Offline authoring has no independent proof of terminal remote tasks.
    // A durable matching Take is the only presently portable proof of success.
    if(history.attempts.some(attempt=>!history.takes.some(take=>take.attemptId===attempt.id)))throw Error("Original Clip has an unresolved attempt; reconcile before splitting");
    const selected=ep.selections[r.clipId];
    const originalPrompt=base+"/prompts/"+r.clipId+".md";
    const lineage={
        version:1,kind:"split-clip",projectId:project.project.id,episodeId:r.episodeId,sceneId:scene.id,
        sourceClip:clip,sourcePrompt:{path:originalPrompt,sha256:project.inputHashes[originalPrompt]},
        ...(selected?{selection:{...selected,sha256:project.inputHashes[selected.file]}}:{}),
        historyDigest:digest(history),attemptIds:history.attempts.map(a=>a.id),
        takes:history.takes.map(t=>({id:t.id,file:t.file,sha256:t.sha256})),
        successors:[{id:r.firstClipId,shotIds:clip.shotIds.slice(0,cut)},{id:r.secondClipId,shotIds:clip.shotIds.slice(cut)}]
    };
    for(const take of history.takes){
        if(hashFolderFile(root,take.file)!==take.sha256)throw Error("Historical Take bytes changed: "+take.id);
    }
    const makeClip=(clipId:string,shotIds:string[]):FolderClip=>{
        // Preserve inherited cast and stable per-shot Picture selectors; all
        // opaque original metadata stays in sourceClip lineage.
        const pictureOrder=clip.pictureOrder?.map(slot=>({...slot,shotIds:slot.shotIds.filter(s=>shotIds.includes(s))})).filter(slot=>slot.shotIds.length);
        return {id:clipId,shotIds,...(clip.cast?{cast:clip.cast}:{}),...(pictureOrder?.length?{pictureOrder}:{})};
    };
    const first=makeClip(r.firstClipId,clip.shotIds.slice(0,cut)),second=makeClip(r.secondClipId,clip.shotIds.slice(cut));
    const scenePath=base+"/scenes/"+scene.id+".json",episodePath=base+"/episode.json",selectionPath=base+"/selections.json";
    const rawScene=JSON.parse(project.sourceFiles[scenePath]),rawEpisode=JSON.parse(project.sourceFiles[episodePath]);
    const prior=rawScene.clipLineage??[];
    if(!Array.isArray(prior))throw Error("Invalid existing Clip lineage");
    if(prior.some((row:any)=>row?.sourceClip?.id===r.clipId))throw Error("Clip has already been retired");
    rawScene.clipLineage=[...prior,lineage];
    rawScene.clips=scene.clips.flatMap(c=>c.id===r.clipId?[first,second]:[c]);
    const boundaries=ep.boundaries??[];
    rawEpisode.boundaries=[...boundaries.map(boundary=>({...boundary,from:boundary.from===r.clipId?r.secondClipId:boundary.from,to:boundary.to===r.clipId?r.firstClipId:boundary.to})),
        folderBoundarySchema.parse({from:r.firstClipId,to:r.secondClipId,tailFrame:false,motionContext:false,reason:r.boundaryReason})];
    // An old dependent edge changes its formal from/to target, but preserves
    // its declared dependency intent; existing execution preflight may block.
    const rawSelections=JSON.parse(project.sourceFiles[selectionPath]);
    delete rawSelections[r.clipId];
    const changes:FolderStructuralChange[]=[
        {path:base+"/prompts/"+r.firstClipId+".md",before:null,after:r.firstPrompt},
        {path:base+"/prompts/"+r.secondClipId+".md",before:null,after:r.secondPrompt},
        ...(selected?[{path:selectionPath,before:project.sourceFiles[selectionPath],after:encode(rawSelections)}]:[]),
        {path:episodePath,before:project.sourceFiles[episodePath],after:encode(rawEpisode)},
        {path:scenePath,before:project.sourceFiles[scenePath],after:encode(rawScene)},
    ];
    return {changes,lineageHash:digest(lineage),request:r,reviewRequired};
}
function checkSuccessorDialogue(before:FolderProject,after:FolderProject,request:FolderSplitClipRequest){
    const r=request;
    const blocks=(project:FolderProject,clipId:string)=>{
        const text=renderFolderPromptTiming(project,r.episodeId,clipId,project.episodes[r.episodeId].prompts[clipId]).text;
        const blocks=[...text.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m=>m[0]);
        if((text.match(/<d(?:\s[^>]*)?>/giu)?.length??0)!==blocks.length||(text.match(/<\/d>/giu)?.length??0)!==blocks.length)throw Error("Unbalanced authored dialogue wrappers");
        return blocks;
    };
    const original=blocks(before,r.clipId);
    if(original.length&&canonicalProduction(original)!==canonicalProduction([...blocks(after,r.firstClipId),...blocks(after,r.secondClipId)]))throw Error("Successor dialogue blocks must preserve exact original <d> blocks and order");
}
export function previewFolderSplitClip(root:string,request:FolderSplitClipRequest):FolderSplitClipPlan{
    const before=readFolderProject(root,{includeSourceFiles:true});
    const split=buildSplit(root,before,request);
    const overrides=Object.fromEntries(split.changes.map(c=>[c.path,c.after]));
    const after=readFolderProject(root,{textOverrides:overrides,allowMissingPromptOverrides:split.changes.filter(c=>c.before===null).map(c=>c.path)});
    checkSuccessorDialogue(before,after,request);
    folderClipInput(after,request.episodeId,request.firstClipId);
    folderClipInput(after,request.episodeId,request.secondClipId);
    const data={version:1 as const,kind:"split-clip" as const,projectId:before.project.id,inputs:before.inputHashes,postHashes:after.inputHashes,...split,mediaSubmitted:false as const};
    return {...data,id:digest(data)};
}
export function applyFolderSplitClip(root:string,plan:FolderSplitClipPlan){
    if(!plan||plan.version!==1||plan.kind!=="split-clip")throw Error("Invalid split Clip plan");
    const {id,...payload}=plan;
    if(digest(payload)!==id)throw Error("Split Clip plan digest mismatch");
    return applyFolderStructuralTransaction(root,plan,(before,after,replayOrResume)=>{
        const split=buildSplit(root,before,plan.request,replayOrResume);
        if(canonicalProduction(split.changes)!==canonicalProduction(plan.changes)||canonicalProduction(split.reviewRequired)!==canonicalProduction(plan.reviewRequired)||split.lineageHash!==plan.lineageHash)throw Error("Split Clip preview no longer matches original identity or history");
        if(split.reviewRequired.length&&!plan.request.reviewAcknowledged)throw Error("Structural review required; preview again with explicit reviewAcknowledged:true after reviewing warnings");
        checkSuccessorDialogue(before,after,plan.request);
        folderClipInput(after,plan.request.episodeId,plan.request.firstClipId);
        folderClipInput(after,plan.request.episodeId,plan.request.secondClipId);
    });
}

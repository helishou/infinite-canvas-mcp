import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {type FolderProject,type FolderClip,folderBoundarySchema,folderShotSchema,readFolderProject,hashFolderFile,isFolderId} from "./folder-project.js";
import {readFolderHistory,folderClipInput} from "./folder-execution.js";
import {parseFolderPrompt,renderFolderPromptTiming,resolveFolderSpeech} from "./folder-prompt-timing.js";
import {canonicalProduction} from "./production-canonical.js";
import {assertFolderEpisodeArchives,assertFolderInputLocks} from "./folder-input-lock.js";
import {applyFolderStructuralTransaction,type FolderStructuralTransaction,type FolderStructuralChange} from "./folder-transactions.js";

const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
const digest=(value:unknown)=>sha(canonicalProduction(value));
const id=isFolderId;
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
    const overrides=Object.fromEntries(split.changes.filter(c=>c.after!==null).map(c=>[c.path,c.after as string]));
    const after=readFolderProject(root,{textOverrides:overrides,allowMissingPromptOverrides:split.changes.filter(c=>c.before===null).map(c=>c.path)});
    assertFolderEpisodeArchives(before,after);
    assertFolderInputLocks(before,after);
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

export type FolderMergeClipsRequest={
    episodeId:string;firstClipId:string;secondClipId:string;newClipId:string;
    prompt:string;reviewAcknowledged?:true;
};
export type FolderMoveClipRequest={
    episodeId:string;clipId:string;newClipId:string;beforeClipId:string|null;
    prompt:string;boundaries:unknown[];reviewAcknowledged?:true;
};
export type FolderSplitShotRequest={
    episodeId:string;clipId:string;shotId:string;firstShotId:string;secondShotId:string;
    firstShot:Record<string,unknown>;secondShot:Record<string,unknown>;
    splitDialogue?:true;
    newClipId:string;prompt:string;reviewAcknowledged?:true;
};
type ExtraStructureRequest=FolderMergeClipsRequest|FolderSplitShotRequest|FolderMoveClipRequest;
type ExtraStructureKind="merge-clips"|"split-shot"|"move-clip";
export type FolderMergeClipsPlan=FolderStructuralTransaction&{version:1;kind:"merge-clips";request:FolderMergeClipsRequest;lineageHash:string;reviewRequired:string[];mediaSubmitted:false};
export type FolderSplitShotPlan=FolderStructuralTransaction&{version:1;kind:"split-shot";request:FolderSplitShotRequest;lineageHash:string;reviewRequired:string[];mediaSubmitted:false};
export type FolderMoveClipPlan=FolderStructuralTransaction&{version:1;kind:"move-clip";request:FolderMoveClipRequest;lineageHash:string;reviewRequired:string[];mediaSubmitted:false};
type ExtraStructurePlan=FolderMergeClipsPlan|FolderSplitShotPlan|FolderMoveClipPlan;

function newClipIdentity(root:string,project:FolderProject,episodeId:string,clipId:string,allowPublished:boolean){
    const base="episodes/"+episodeId,promptDir=path.join(root,base,"prompts");
    const ep=project.episodes[episodeId];
    const historical=Object.values(ep.sceneRecords).flatMap(scene=>Array.isArray(scene.clipLineage)?scene.clipLineage:[]);
    if(Object.keys(ep.prompts).some(c=>c.toLowerCase()===clipId.toLowerCase())||
        historical.some((row:any)=>typeof row?.sourceClip?.id==="string"&&row.sourceClip.id.toLowerCase()===clipId.toLowerCase())||
        !allowPublished&&fs.readdirSync(promptDir).some(n=>n.toLowerCase()===clipId.toLowerCase()+".md")||
        historyExists(root,episodeId,clipId))throw Error("New Clip identity is already used: "+clipId);
}
function oldClipLineage(root:string,project:FolderProject,episodeId:string,sceneId:string,clip:FolderClip,kind:ExtraStructureKind,successor:FolderClip,sourceShot?:unknown){
    const history=readFolderHistory(project,episodeId,clip.id),ep=project.episodes[episodeId];
    if(history.attempts.some(attempt=>!history.takes.some(take=>take.attemptId===attempt.id)))throw Error("Original Clip has an unresolved attempt; reconcile before structural editing");
    for(const take of history.takes)if(hashFolderFile(root,take.file)!==take.sha256)throw Error("Historical Take bytes changed: "+take.id);
    const selected=ep.selections[clip.id],sourcePrompt="episodes/"+episodeId+"/prompts/"+clip.id+".md";
    return {version:1,kind,projectId:project.project.id,episodeId,sceneId,sourceClip:clip,sourcePrompt:{path:sourcePrompt,sha256:project.inputHashes[sourcePrompt]},
        ...(sourceShot?{sourceShot}:{}),...(selected?{selection:{...selected,sha256:project.inputHashes[selected.file]}}:{}),
        historyDigest:digest(history),attemptIds:history.attempts.map(a=>a.id),
        takes:history.takes.map(t=>({id:t.id,file:t.file,sha256:t.sha256})),successors:[{id:successor.id,shotIds:successor.shotIds}]};
}
function exactDialogueBlocks(project:FolderProject,episodeId:string,clipId:string){
    const text=renderFolderPromptTiming(project,episodeId,clipId,project.episodes[episodeId].prompts[clipId]).text;
    const blocks=[...text.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m=>m[0]);
    if((text.match(/<d(?:\s[^>]*)?>/giu)?.length??0)!==blocks.length||(text.match(/<\/d>/giu)?.length??0)!==blocks.length)throw Error("Unbalanced authored dialogue wrappers");
    return blocks;
}
const same=(a:unknown,b:unknown)=>canonicalProduction(a)===canonicalProduction(b);
function checkExtraDialogue(before:FolderProject,after:FolderProject,kind:ExtraStructureKind,request:ExtraStructureRequest){
    const ids=kind==="merge-clips"?[(request as FolderMergeClipsRequest).firstClipId,(request as FolderMergeClipsRequest).secondClipId]:[(request as FolderSplitShotRequest).clipId];
    const original=ids.flatMap(clipId=>exactDialogueBlocks(before,request.episodeId,clipId));
    if(kind==="split-shot"&&(request as FolderSplitShotRequest).splitDialogue===true){
        // A reviewed split preserves the original words, not the obsolete
        // number of speech wrappers. Recompile the successor before commit.
        const next=exactDialogueBlocks(after,request.episodeId,request.newClipId);
        if(next.length!==2)throw Error("Expected two speech fragments in the successor");
        return;
    }
    if(original.length&&!same(original,exactDialogueBlocks(after,request.episodeId,request.newClipId)))throw Error("Successor dialogue blocks must preserve exact original <d> blocks and order");
}
// Generic splits remain silent. Explicit one-line speech has its own checks. Arbitrary
// passthrough fields can contain time-coded utterance/continuity contracts:
// reject unsupported fields rather than guessing/plausibly corrupting them.
const splitShotTextKeys=new Set(["visual","action","description","camera","shotSize","cameraMovement","framing","composition","lighting","notes"]);
const splitShotStructuralKeys=new Set(["id","duration","characters","scene","props"]);
const splitShotDialogueKeys=new Set(["dialogue","utterances","dialogueUtterances","dialogues","voiceover","voiceOver","spoken","speech"]);
const empty=(v:unknown)=>v===null||v===undefined||v===""||Array.isArray(v)&&!v.length;
function splitShotRecords(project:FolderProject,episodeId:string,scene:any,clip:FolderClip,r:FolderSplitShotRequest){
    const source=scene.shots.find((s:any)=>s.id===r.shotId);
    if(!source||!clip.shotIds.includes(r.shotId))throw Error("Unknown shot in Clip");
    const used=new Set(Object.values(project.episodes[episodeId].sceneRecords).flatMap(s=>[
        ...s.shots.map(shot=>shot.id.toLowerCase()),
        ...(Array.isArray(s.clipLineage)?s.clipLineage.flatMap((row:any)=>row?.sourceShot?.id?[String(row.sourceShot.id).toLowerCase()]:[]):[])
    ]));
    if(!id(r.firstShotId)||!id(r.secondShotId)||r.firstShotId.toLowerCase()===r.secondShotId.toLowerCase()||
        [r.firstShotId,r.secondShotId].some(s=>used.has(s.toLowerCase())))throw Error("Split needs two unused stable shot IDs");
    const first=folderShotSchema.parse(r.firstShot),second=folderShotSchema.parse(r.secondShot);
    if(first.id!==r.firstShotId||second.id!==r.secondShotId)throw Error("Explicit shot IDs disagree with authored records");
    if(Math.abs(first.duration+second.duration-source.duration)>1e-8)throw Error("Split shot duration must equal the original");
    const speaking=r.splitDialogue===true;
    if(speaking){
        const prompt=parseFolderPrompt(r.prompt),lines=prompt?.crossShotDialogue;
        const row=source.dialogues?.[0],line=lines?.[0];
        if(clip.shotIds.length!==1||!Array.isArray(source.dialogues)||source.dialogues.length!==1||
            !row?.speaker||!row?.text||!prompt||!line||lines?.length!==1||line.parts.length!==2||
            line.speaker!==row.speaker||line.sourceText!==row.text||
            (row.speakerSubjectId&&row.speakerSubjectId!==line.speakerSubjectId)||
            (row.utteranceId&&row.utteranceId!==line.utteranceId)||
            !same(first.dialogues,source.dialogues)||(second.dialogues!==undefined&&!(Array.isArray(second.dialogues)&&second.dialogues.length===0)))
            throw Error("Spoken split needs one exact original speaker and line on the opening shot and two explicit fragments");
        const blocks=exactDialogueBlocks(project,episodeId,clip.id);
        const match=blocks[0]?.match(/^<d>\[([^\]]+)\] ?([\s\S]*)<\/d>$/u);
        if(blocks.length!==1||!match||match[1]!==line.language||match[2]!==row.text)
            throw Error("Original spoken prompt does not exactly match formal dialogue");
        resolveFolderSpeech(prompt,[first,second],0);
    }
    for(const field of new Set([...Object.keys(source),...Object.keys(first),...Object.keys(second)])){
        if(speaking&&field==="dialogues")continue;
        if(speaking&&field==="camera"&&source.camera&&typeof source.camera==="object"&&
            same(source.camera,first.camera)&&same(source.camera,second.camera))continue;
        if(speaking&&["source_scene_id","scene_id","timeline_id","sourceQuote","subject_usages"].includes(field)){
            if(!same(source[field],first[field])||!same(source[field],second[field]))throw Error("Changed shot context: "+field);
            continue;
        }
        // Retain superseded migration projections in sourceShot lineage only.
        if(speaking&&["duration_frames","videoPrompt","legacyShotId","story_order","title"].includes(field)
            &&first[field]===undefined&&second[field]===undefined)continue;
        if(splitShotDialogueKeys.has(field)){
            if(!empty(source[field])||!empty(first[field])||!empty(second[field])||!same(source[field],first[field])||!same(source[field],second[field]))
                throw Error("Split shot with dialogue or timed utterances needs a dedicated lossless authoring path: "+field);
        }else if(["characters","scene","props"].includes(field)){
            if(!same(source[field],first[field])||!same(source[field],second[field]))throw Error("Split shot reference bindings changed: "+field);
        }else if(!splitShotTextKeys.has(field)&&!splitShotStructuralKeys.has(field))throw Error("Ambiguous shot metadata prevents safe split: "+field);
        else if(splitShotTextKeys.has(field)&&[source[field],first[field],second[field]].some(v=>v!==undefined&&typeof v!=="string"))throw Error("Split shot text field must be explicit plain text: "+field);
    }
    return {source,first,second};
}
function buildExtra(root:string,project:FolderProject,kind:ExtraStructureKind,request:ExtraStructureRequest,allowPublished=false){
    if(!request||!id(request.episodeId)||!id(request.newClipId)||typeof request.prompt!=="string"||!request.prompt.trim()||Buffer.from(request.prompt).toString("utf8")!==request.prompt)throw Error("Structural edit requires stable IDs and explicitly authored prompt");
    const ep=project.episodes[request.episodeId];
    if(!ep||!project.sourceFiles)throw Error("Unknown episode or missing authoring bytes");
    newClipIdentity(root,project,request.episodeId,request.newClipId,allowPublished);
    let scene:typeof ep.sceneRecords[string]|undefined;
    let old:FolderClip[],successor:FolderClip,sourceShot:unknown,replacementShots:any[]|undefined,replacementClips:FolderClip[]|undefined,replacementBoundaries:ReturnType<typeof folderBoundarySchema.parse>[]|undefined;
    const reviewRequired:string[]=[];
    if(kind==="merge-clips"){
        const r=request as FolderMergeClipsRequest;
        if(!id(r.firstClipId)||!id(r.secondClipId)||r.firstClipId===r.secondClipId)throw Error("Merge needs two distinct stable Clip IDs");
        scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===r.firstClipId));
        const index=scene?.clips.findIndex(c=>c.id===r.firstClipId)??-1;
        if(!scene||index<0||scene.clips[index+1]?.id!==r.secondClipId)throw Error("Merge requires ordered adjacent Clips in the same scene");
        old=scene.clips.slice(index,index+2);
        const [first,second]=old;
        if(!same(first.cast,second.cast))throw Error("Conflicting Clip cast overrides cannot be losslessly merged");
        if(first.pictureOrder||second.pictureOrder)throw Error("Explicit Picture ordering requires a dedicated verified merge mapping");
        const shotIds=[...first.shotIds,...second.shotIds],duration=shotIds.reduce((sum,shotId)=>sum+scene!.shots.find(s=>s.id===shotId)!.duration,0);
        if(duration>15+1e-8)throw Error("Merged Clip exceeds 15 seconds");
        const order=scene.shots.map(s=>s.id),indices=shotIds.map(id=>order.indexOf(id));
        if(indices.some((value,i)=>i>0&&value!==indices[i-1]+1))throw Error("Merge requires consecutive shots in authored order");
        const internal=(ep.boundaries??[]).filter(b=>b.from===first.id&&b.to===second.id);
        if(internal.length>1||internal.some(b=>b.tailFrame||b.motionContext||b.videoContinuation))throw Error("Cannot merge an explicit inter-Clip media continuation");
        successor={id:r.newClipId,shotIds,...(first.cast?{cast:first.cast}:{})};
        reviewRequired.push("Explicitly review the merged Prompt and reference order in its new Clip context");
    }else if(kind==="move-clip"){
        const r=request as FolderMoveClipRequest;
        if(!id(r.clipId)||r.beforeClipId!==null&&!id(r.beforeClipId)||r.beforeClipId===r.clipId)throw Error("Move requires a stable source and a different insertion target or null for scene end");
        scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===r.clipId));
        const clip=scene?.clips.find(c=>c.id===r.clipId);
        if(!scene||!clip)throw Error("Unknown source Clip");
        if(r.beforeClipId!==null&&!scene.clips.some(c=>c.id===r.beforeClipId))throw Error("Move currently supports insertion within the same scene only");
        const sequence=scene.clips.flatMap(c=>c.shotIds);
        if(!same(sequence,scene.shots.map(s=>s.id)))throw Error("Ambiguous authored shot order prevents deterministic move");
        old=[clip];successor={...clip,id:r.newClipId};
        const others=scene.clips.filter(c=>c.id!==clip.id);
        const at=r.beforeClipId===null?others.length:others.findIndex(c=>c.id===r.beforeClipId);
        if(at===scene.clips.findIndex(c=>c.id===clip.id))throw Error("Move would retain the original order");
        replacementClips=[...others.slice(0,at),successor,...others.slice(at)];
        const shotById=new Map(scene.shots.map(s=>[s.id,s]));
        replacementShots=replacementClips.flatMap(c=>c.shotIds.map(id=>shotById.get(id)!));
        const oldOrder=ep.scenes.flatMap(id=>ep.sceneRecords[id].clips.map(c=>c.id)),newOrder=ep.scenes.flatMap(id=>(id===scene!.id?replacementClips!:ep.sceneRecords[id].clips).map(c=>c.id));
        const pairs=(ids:string[])=>ids.slice(1).map((to,i)=>ids[i]+"/"+to);
        const oldPairs=new Set(pairs(oldOrder)),newPairs=new Set(pairs(newOrder)),affected=new Set([...newPairs].filter(pair=>!oldPairs.has(pair)));
        const existing=ep.boundaries??[];
        if(existing.some(b=>!oldPairs.has(b.from+"/"+b.to))||new Set(existing.map(b=>b.from+"/"+b.to)).size!==existing.length)throw Error("Existing continuity declarations are not uniquely adjacent");
        // Never silently drop an actual media/tail dependency. A separate
        // explicit continuity repair is required before moving its endpoint.
        if(existing.some(b=>!newPairs.has(b.from+"/"+b.to)&&(b.tailFrame||b.motionContext||b.videoContinuation)))throw Error("Move would break an explicit media continuation");
        if(!Array.isArray(r.boundaries))throw Error("Move requires explicit replacement continuity boundaries");
        const reviewed=r.boundaries.map(b=>folderBoundarySchema.parse(b)),reviewedPairs=reviewed.map(b=>b.from+"/"+b.to);
        if(reviewedPairs.length!==affected.size||new Set(reviewedPairs).size!==reviewedPairs.length||reviewedPairs.some(pair=>!affected.has(pair)))throw Error("Move requires one reviewed boundary for each newly adjacent Clip pair");
        replacementBoundaries=[...existing.filter(b=>newPairs.has(b.from+"/"+b.to)),...reviewed];
        // The source receives a new identity, but adjacent surviving Clips
        // may also have changed frozen incoming-boundary inputs. Do not
        // leave their old formal video selected against a changed input.
        const affectedSurvivors=new Set([...affected].map(pair=>pair.split("/")[1]).filter(c=>c!==successor.id));
        for(const oldPair of oldPairs)if(!newPairs.has(oldPair)){
            const to=oldPair.split("/")[1];if(to!==clip.id)affectedSurvivors.add(to);
        }
        for(const survivor of affectedSurvivors){
            const history=readFolderHistory(project,r.episodeId,survivor);
            if(history.attempts.some(a=>!history.takes.some(t=>t.attemptId===a.id)))throw Error("Move affects a Clip with unresolved attempt: "+survivor);
            // Retiring a second unrelated Clip would expand this operation
            // unexpectedly. Explicitly require the user to resolve selection
            // first; preserve all existing bytes and historical identity.
            if(ep.selections[survivor])throw Error("Move changes selected neighboring Clip input; resolve selection before moving: "+survivor);
        }
        reviewRequired.push("Review moved Clip in its new narrative order and explicit affected continuity boundaries");
    }else{
        const r=request as FolderSplitShotRequest;
        if(!id(r.clipId)||!id(r.shotId))throw Error("Split shot requires stable source Clip and shot");
        scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===r.clipId));
        const clip=scene?.clips.find(c=>c.id===r.clipId);
        if(!scene||!clip)throw Error("Unknown folder Clip");
        const split=splitShotRecords(project,r.episodeId,scene,clip,r);
        sourceShot=split.source;
        old=[clip];
        const substitute=(ids:string[])=>ids.flatMap(id=>id===r.shotId?[r.firstShotId,r.secondShotId]:[id]);
        replacementShots=scene.shots.flatMap(s=>s.id===r.shotId?[split.first,split.second]:[s]);
        const pictureOrder=clip.pictureOrder?.map(slot=>({...slot,shotIds:substitute(slot.shotIds)}));
        successor={id:r.newClipId,shotIds:substitute(clip.shotIds),...(clip.cast?{cast:clip.cast}:{}),...(pictureOrder?{pictureOrder}:{})};
        reviewRequired.push(r.splitDialogue===true?"Review speech cut, speaker visibility and both authored shots":"Review explicit silent-shot split and authored visual/action semantics");
    }
    const IDs=old.map(c=>c.id);
    for(const clip of old){
        if(!exactDialogueBlocks(project,request.episodeId,clip.id).length)reviewRequired.push("Original Clip "+clip.id+" has no explicit <d> blocks; verify preserved formal dialogue and narrative semantics");
        const opaque=Object.keys(clip).filter(k=>!["id","shotIds","cast","pictureOrder"].includes(k));
        if(opaque.length)reviewRequired.push(kind==="move-clip"?"Opaque original Clip fields retained in lineage and copied into successor; review contextual meaning: "+opaque.join(", "):"Opaque original Clip fields retained in lineage, not copied into successor: "+opaque.join(", "));
    }
    const base="episodes/"+request.episodeId,scenePath=base+"/scenes/"+scene!.id+".json",episodePath=base+"/episode.json",selectionPath=base+"/selections.json";
    const rawScene=JSON.parse(project.sourceFiles[scenePath]),rawEpisode=JSON.parse(project.sourceFiles[episodePath]),rawSelections=JSON.parse(project.sourceFiles[selectionPath]);
    const prior=rawScene.clipLineage??[];
    if(!Array.isArray(prior)||prior.some((row:any)=>IDs.includes(row?.sourceClip?.id)))throw Error("Invalid or retired source Clip lineage");
    const lineage=old.map(c=>oldClipLineage(root,project,request.episodeId,scene!.id,c,kind,successor,sourceShot));
    rawScene.clipLineage=[...prior,...lineage];
    rawScene.clips=replacementClips??scene!.clips.flatMap(c=>c.id===IDs[0]?[successor]:IDs.includes(c.id)?[]:[c]);
    if(replacementShots)rawScene.shots=replacementShots;
    const boundaries=replacementBoundaries??(ep.boundaries??[]).filter(b=>!IDs.includes(b.from)||!IDs.includes(b.to)).map(b=>({...b,from:IDs.includes(b.from)?successor.id:b.from,to:IDs.includes(b.to)?successor.id:b.to}));
    const keys=boundaries.map(b=>b.from+"/"+b.to);
    if(new Set(keys).size!==keys.length)throw Error("Ambiguous successor continuity boundaries");
    rawEpisode.boundaries=boundaries;
    let selectionChanged=false;
    for(const id of IDs)if(Object.hasOwn(rawSelections,id)){delete rawSelections[id];selectionChanged=true;}
    const changes:FolderStructuralChange[]=[
        {path:base+"/prompts/"+request.newClipId+".md",before:null,after:request.prompt},
        ...(selectionChanged?[{path:selectionPath,before:project.sourceFiles[selectionPath],after:encode(rawSelections)}]:[]),
        {path:episodePath,before:project.sourceFiles[episodePath],after:encode(rawEpisode)},
        {path:scenePath,before:project.sourceFiles[scenePath],after:encode(rawScene)}
    ];
    return {changes,lineageHash:digest(lineage),reviewRequired,request};
}
function previewExtra(root:string,kind:ExtraStructureKind,request:ExtraStructureRequest):ExtraStructurePlan{
    const before=readFolderProject(root,{includeSourceFiles:true});
    const split=buildExtra(root,before,kind,request);
    const after=readFolderProject(root,{textOverrides:Object.fromEntries(split.changes.filter(c=>c.after!==null).map(c=>[c.path,c.after as string])),allowMissingPromptOverrides:split.changes.filter(c=>c.before===null).map(c=>c.path)});
    assertFolderEpisodeArchives(before,after);
    assertFolderInputLocks(before,after);
    checkExtraDialogue(before,after,kind,request);
    folderClipInput(after,request.episodeId,request.newClipId);
    const data={version:1 as const,kind,projectId:before.project.id,inputs:before.inputHashes,postHashes:after.inputHashes,...split,mediaSubmitted:false as const};
    return {...data,id:digest(data)} as ExtraStructurePlan;
}
function applyExtra(root:string,plan:ExtraStructurePlan,kind:ExtraStructureKind){
    if(!plan||plan.version!==1||plan.kind!==kind)throw Error("Invalid structural operation plan");
    const {id,...payload}=plan;
    if(digest(payload)!==id)throw Error("Structural plan digest mismatch");
    return applyFolderStructuralTransaction(root,plan,(before,after,replayOrResume)=>{
        const split=buildExtra(root,before,kind,plan.request,replayOrResume);
        if(!same(split.changes,plan.changes)||!same(split.reviewRequired,plan.reviewRequired)||split.lineageHash!==plan.lineageHash)throw Error("Structural preview no longer matches original identity or history");
        if(split.reviewRequired.length&&plan.request.reviewAcknowledged!==true)throw Error("Structural review required; preview again with explicit reviewAcknowledged:true");
        checkExtraDialogue(before,after,kind,plan.request);
        folderClipInput(after,plan.request.episodeId,plan.request.newClipId);
    });
}
export const previewFolderMergeClips=(root:string,request:FolderMergeClipsRequest)=>previewExtra(root,"merge-clips",request) as FolderMergeClipsPlan;
export const applyFolderMergeClips=(root:string,plan:FolderMergeClipsPlan)=>applyExtra(root,plan,"merge-clips");
export const previewFolderSplitShot=(root:string,request:FolderSplitShotRequest)=>previewExtra(root,"split-shot",request) as FolderSplitShotPlan;
export const applyFolderSplitShot=(root:string,plan:FolderSplitShotPlan)=>applyExtra(root,plan,"split-shot");

export const previewFolderMoveClip=(root:string,request:FolderMoveClipRequest)=>previewExtra(root,"move-clip",request) as FolderMoveClipPlan;
export const applyFolderMoveClip=(root:string,plan:FolderMoveClipPlan)=>applyExtra(root,plan,"move-clip");

/** Formal retirement: remove a Clip from the production graph, record its
 * lineage (source bytes, history, selection) in the scene, and delete the
 * prompt file inside the same structural transaction. Retired bytes stay
 * recoverable from the transaction's before-snapshot history objects. */
export type FolderRetireClipRequest={
    episodeId:string;clipId:string;reason:string;replacementIds?:string[];
    reviewAcknowledged?:true;
};
export type FolderRetireClipPlan=FolderStructuralTransaction&{version:1;kind:"retire-clip";request:FolderRetireClipRequest;lineageHash:string;reviewRequired:string[];mediaSubmitted:false};
function buildRetire(root:string,project:FolderProject,request:FolderRetireClipRequest,allowPublished=false){
    if(!request||![request.episodeId,request.clipId].every(id)||typeof request.reason!=="string"||!request.reason.trim()||
        (request.replacementIds!==undefined&&(!Array.isArray(request.replacementIds)||request.replacementIds.some(x=>!id(x)))))
        throw Error("Retire requires stable IDs and an explicit reason");
    const r={episodeId:request.episodeId,clipId:request.clipId,reason:request.reason,
        ...(request.replacementIds?.length?{replacementIds:[...request.replacementIds]}:{}),
        ...(request.reviewAcknowledged===true?{reviewAcknowledged:true as const}:{})};
    const ep=project.episodes[r.episodeId];
    if(!ep)throw Error("Unknown folder episode");
    const scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(clip=>clip.id===r.clipId)),clip=scene?.clips.find(c=>c.id===r.clipId);
    if(!scene||!clip)throw Error("Unknown folder Clip");
    if(!project.sourceFiles)throw Error("Full authoring bytes required");
    const reviewRequired:string[]=[];
    const history=readFolderHistory(project,r.episodeId,r.clipId);
    if(history.attempts.some(attempt=>!history.takes.some(take=>take.attemptId===attempt.id)))throw Error("Original Clip has an unresolved attempt; reconcile before retiring");
    for(const take of history.takes)if(hashFolderFile(root,take.file)!==take.sha256)throw Error("Historical Take bytes changed: "+take.id);
    const base="episodes/"+r.episodeId,scenePath=base+"/scenes/"+scene.id+".json",episodePath=base+"/episode.json",selectionPath=base+"/selections.json";
    const promptPath=base+"/prompts/"+r.clipId+".md";
    const selected=ep.selections[r.clipId];
    if(selected)reviewRequired.push("Retired Clip has a formal selection; it is removed and preserved inside the lineage row");
    if(scene.clips.length===1)reviewRequired.push("Retiring the only Clip of this scene leaves an empty formal scene");
    const rawScene=JSON.parse(project.sourceFiles[scenePath]),rawEpisode=JSON.parse(project.sourceFiles[episodePath]),rawSelections=JSON.parse(project.sourceFiles[selectionPath]);
    const prior=rawScene.clipLineage??[];
    if(!Array.isArray(prior)||prior.some((row:any)=>row?.sourceClip?.id===r.clipId))throw Error("Clip has already been retired");
    const lineage={
        version:1,kind:"retire-clip",projectId:project.project.id,episodeId:r.episodeId,sceneId:scene.id,
        sourceClip:clip,sourcePrompt:{path:promptPath,sha256:project.inputHashes[promptPath]},
        sourceShots:clip.shotIds.map(sid=>scene.shots.find(s=>s.id===sid)).filter(Boolean),
        ...(selected?{selection:{...selected,sha256:project.inputHashes[selected.file]}}:{}),
        historyDigest:digest(history),attemptIds:history.attempts.map(a=>a.id),
        takes:history.takes.map(t=>({id:t.id,file:t.file,sha256:t.sha256})),
        reason:r.reason,...(r.replacementIds?.length?{replacementIds:[...r.replacementIds]}:{})
    };
    rawScene.clipLineage=[...prior,lineage];
    rawScene.clips=scene.clips.filter(c=>c.id!==r.clipId);
    rawScene.shots=scene.shots.filter(s=>!clip.shotIds.includes(s.id));
    rawEpisode.boundaries=(ep.boundaries??[]).filter(b=>b.from!==r.clipId&&b.to!==r.clipId);
    let selectionChanged=false;
    if(Object.hasOwn(rawSelections,r.clipId)){delete rawSelections[r.clipId];selectionChanged=true;}
    const changes:FolderStructuralChange[]=[
        ...(selectionChanged?[{path:selectionPath,before:project.sourceFiles[selectionPath],after:encode(rawSelections)}]:[]),
        {path:episodePath,before:project.sourceFiles[episodePath],after:encode(rawEpisode)},
        {path:scenePath,before:project.sourceFiles[scenePath],after:encode(rawScene)},
        {path:promptPath,before:project.sourceFiles[promptPath],after:null,reason:r.reason,...(r.replacementIds?.length?{replacementIds:[...r.replacementIds]}:{})},
    ];
    return {changes,lineageHash:digest(lineage),reviewRequired,request:r};
}
export function previewFolderRetireClip(root:string,request:FolderRetireClipRequest):FolderRetireClipPlan{
    const before=readFolderProject(root,{includeSourceFiles:true});
    const retire=buildRetire(root,before,request);
    const after=readFolderProject(root,{textOverrides:Object.fromEntries(retire.changes.filter(c=>c.after!==null).map(c=>[c.path,c.after as string]))});
    assertFolderEpisodeArchives(before,after);
    assertFolderInputLocks(before,after);
    if(Object.hasOwn(after.episodes[request.episodeId].prompts,request.clipId))throw Error("Retired Clip is still referenced by the poststate");
    const data={version:1 as const,kind:"retire-clip" as const,projectId:before.project.id,inputs:before.inputHashes,postHashes:after.inputHashes,...retire,mediaSubmitted:false as const};
    return {...data,id:digest(data)};
}
export function applyFolderRetireClip(root:string,plan:FolderRetireClipPlan){
    if(!plan||plan.version!==1||plan.kind!=="retire-clip")throw Error("Invalid retire Clip plan");
    const {id,...payload}=plan;
    if(digest(payload)!==id)throw Error("Retire Clip plan digest mismatch");
    return applyFolderStructuralTransaction(root,plan,(before,after,replayOrResume)=>{
        const retire=buildRetire(root,before,plan.request,replayOrResume);
        if(canonicalProduction(retire.changes)!==canonicalProduction(plan.changes)||retire.lineageHash!==plan.lineageHash)throw Error("Retire preview no longer matches original identity or history");
        if(retire.reviewRequired.length&&plan.request.reviewAcknowledged!==true)throw Error("Structural review required; preview again with explicit reviewAcknowledged:true");
        if(Object.hasOwn(after.episodes[plan.request.episodeId].prompts,plan.request.clipId))throw Error("Retired Clip is still referenced by the poststate");
    });
}

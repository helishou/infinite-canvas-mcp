import { canonicalProduction } from "./production-canonical.js";
import { readFolderProject, type FolderProject } from "./folder-project.js";
import { auditFolderReferences, previewFolderLook, resolveFolderReferences } from "./folder-references.js";
import { applyFolderEditPlan, buildFolderEditPlan, type FolderEditPlan } from "./folder-transactions.js";

export type FolderReferenceControl = {
    episodeId:string; clipId:string; assetId:string; lookId?:string; shotId?:string;
};

function locateClip(project:FolderProject,episodeId:string,clipId:string) {
    const episode=project.episodes[episodeId];
    if(!episode)throw new Error("Unknown episode: "+episodeId);
    for(const sceneId of episode.scenes){
        const scene=episode.sceneRecords[sceneId];
        const clip=scene.clips.find(row=>row.id===clipId);
        if(clip)return {episode,sceneId,scene,clip};
    }
    throw new Error("Unknown Clip: "+episodeId+"/"+clipId);
}

/** Pin an explicit look on a Clip cast or a single Shot, or remove that
 * override to restore inheritance. Only the exact scene source is changed;
 * no prose, identity, duration or media is rewritten. */
export function planFolderReferenceControl(project:FolderProject,input:FolderReferenceControl,mode:"pin"|"inherit") {
    const {episode,sceneId,scene,clip}=locateClip(project,input.episodeId,input.clipId);
    const asset=project.assets[input.assetId];
    if(!asset||asset.kind!=="character")throw new Error("Unknown character: "+input.assetId);
    if(mode==="pin"){
        if(!input.lookId||!Object.hasOwn(asset.looks,input.lookId))throw new Error("Unknown look for "+input.assetId);
    }
    if(input.shotId&&!clip.shotIds.includes(input.shotId))throw new Error("Shot does not belong to the Clip");
    const file="episodes/"+episode.id+"/scenes/"+sceneId+".json";
    const source=project.sourceFiles?.[file];
    if(source===undefined)throw new Error("Missing editable scene source");
    const data=JSON.parse(source);
    if(input.shotId){
        const shot=(data.shots as any[]).find(row=>row.id===input.shotId);
        const character=shot?.characters?.find((row:any)=>row.assetId===input.assetId);
        if(!character)throw new Error("Character is not visible in the selected Shot");
        if(mode==="pin")character.lookId=input.lookId;
        else delete character.lookId;
    }else{
        const cast=data.clips.find((row:any)=>row.id===clip.id)?.cast;
        if(mode==="pin")data.clips.find((row:any)=>row.id===clip.id).cast={...cast,[input.assetId]:{lookId:input.lookId}};
        else if(cast)delete cast[input.assetId];
        else return {episodeId:episode.id,sceneId,clipId:clip.id,assetId:input.assetId,mode,query:input,plan:null,changed:false};
    }
    const after=JSON.stringify(data,null,2)+"\n";
    if(after===source)return {episodeId:episode.id,sceneId,clipId:clip.id,assetId:input.assetId,mode,query:input,plan:null,changed:false};
    const plan=buildFolderEditPlan(project.inputHashes,[{path:file,beforeSha256:project.inputHashes[file],after}]);
    return {episodeId:episode.id,sceneId,clipId:clip.id,assetId:input.assetId,mode,query:input,plan,changed:true};
}

/** Strict replay of a pin/inherit plan: only the reviewed scene path may
 * change, and the recomputed poststate must match the reviewed plan exactly. */
export function applyFolderReferenceControl(root:string,input:unknown,mode:"pin"|"inherit",rawPlan:unknown) {
    const query=input as FolderReferenceControl;
    const project=readFolderProject(root,{includeSourceFiles:true});
    const fresh=planFolderReferenceControl(project,query,mode);
    const reviewed=rawPlan as FolderEditPlan;
    if(!reviewed||typeof reviewed!=="object")throw new Error("Invalid reference control plan");
    if(!fresh.plan&&Array.isArray(reviewed.changes)&&!reviewed.changes.length)
        return {planId:reviewed.id,status:"already-applied" as const,writes:0,mediaSubmitted:false as const,authority:[]};
    if(!fresh.plan||reviewed.id!==fresh.plan.id||canonicalProduction(reviewed.changes)!==canonicalProduction(fresh.plan.changes))
        throw new Error("Reference control plan is stale or does not match the reviewed operation");
    const result=applyFolderEditPlan(root,fresh.plan);
    const explain=resolveFolderReferences(readFolderProject(root)).find(row=>row.episodeId===query.episodeId&&row.clipId===query.clipId);
    return {...result,authority:explain?.uses.filter(use=>use.assetId===query.assetId).map(use=>use.authority)??[]};
}

/** Compare current resolved references with a candidate look/default change,
 * including explicit pins and offscreen exclusions. */
export function compareFolderLook(project:FolderProject,input:{assetId:string;lookId:string;episodeId?:string}) {
    const preview=previewFolderLook(project,input);
    const referenceIssueCount=project.project.episodes.reduce((count,episodeId)=>
        count+auditFolderReferences(project,episodeId).issues.length,0);
    return {assetId:input.assetId,lookId:input.lookId,previousLookId:preview.previousLookId,scope:preview.scope,
        changed:preview.affected,unchanged:preview.unchanged,blockers:preview.blockers,
        referenceIssueCount,mediaSubmitted:false as const};
}

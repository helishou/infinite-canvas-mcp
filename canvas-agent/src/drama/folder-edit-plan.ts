import { readFileSync } from "node:fs";
import { canonicalProduction } from "./production-canonical.js";
import { readFolderProject, type FolderProject, type FolderScene } from "./folder-project.js";
import { compileFolderPrompt, resolveFolderReferences } from "./folder-references.js";
import { buildFolderEditPlan, type FolderEditPlan } from "./folder-transactions.js";

export type FolderOperation =
    | {type:"set_character_default_look";characterId:string;lookId:string}
    | {type:"set_episode_character_look";episodeId:string;characterId:string;lookId:string}
    | {type:"set_scene_environment";sceneId:string;assetId:string;lookId?:string;episodeId?:string;sceneIds?:string[];targetIds?:string[]}
    | {type:"set_clip_prompt";episodeId:string;clipId:string;prompt:string};

export type FolderChangeSpec = {version:1;operations:FolderOperation[]};

const own=<T>(values:Readonly<Record<string,T>>|undefined,key:string):T|undefined=>
    values&&Object.hasOwn(values,key)?values[key]:undefined;
const identifier=/^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function parseSpec(raw:unknown):FolderChangeSpec {
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new Error("Expected a version 1 edit plan");
    const spec=raw as Record<string,any>;
    if(spec.version!==1||!Array.isArray(spec.operations)||!spec.operations.length)throw new Error("Expected a version 1 plan with operations");
    const operations=spec.operations.map((op:any)=>{
        if(!op||typeof op!=="object")throw new Error("Invalid edit operation");
        if(op.type==="set_character_default_look"){
            if(!identifier.test(op.characterId)||!identifier.test(op.lookId))throw new Error("Invalid character default look operation");
            return {type:op.type,characterId:op.characterId,lookId:op.lookId};
        }
        if(op.type==="set_episode_character_look"){
            if(!identifier.test(op.episodeId)||!identifier.test(op.characterId)||!identifier.test(op.lookId))throw new Error("Invalid episode character look operation");
            return {type:op.type,episodeId:op.episodeId,characterId:op.characterId,lookId:op.lookId};
        }
        if(op.type==="set_scene_environment"){
            if(!identifier.test(op.sceneId)||!identifier.test(op.assetId)||op.lookId!==undefined&&!identifier.test(op.lookId)||
                op.episodeId!==undefined&&!identifier.test(op.episodeId)||
                op.sceneIds!==undefined&&(!Array.isArray(op.sceneIds)||op.sceneIds.some((id:unknown)=>typeof id!=="string"||!identifier.test(id)))||
                op.targetIds!==undefined&&(!Array.isArray(op.targetIds)||op.targetIds.some((id:unknown)=>typeof id!=="string"||!identifier.test(id))))
                throw new Error("Invalid scene environment operation");
            return {type:op.type,sceneId:op.sceneId,assetId:op.assetId,...(op.lookId===undefined?{}:{lookId:op.lookId}),
                ...(op.episodeId===undefined?{}:{episodeId:op.episodeId}),...(op.sceneIds===undefined?{}:{sceneIds:op.sceneIds}),
                ...(op.targetIds===undefined?{}:{targetIds:op.targetIds})};
        }
        if(op.type==="set_clip_prompt"){
            if(!identifier.test(op.episodeId)||!identifier.test(op.clipId)||typeof op.prompt!=="string"||!op.prompt.trim())
                throw new Error("Invalid clip prompt operation");
            return {type:op.type,episodeId:op.episodeId,clipId:op.clipId,prompt:op.prompt};
        }
        throw new Error("Unsupported edit operation: "+String(op.type));
    });
    return {version:1,operations};
}

function computeSourceChanges(project:FolderProject,spec:FolderChangeSpec):Map<string,string> {
    const changes=new Map<string,string>();
    const setJson=(path:string,mutate:(data:any)=>void)=>{
        const base=changes.get(path)??project.sourceFiles![path];
        if(base===undefined)throw new Error("Missing editable source: "+path);
        const data=JSON.parse(base);
        mutate(data);
        changes.set(path,JSON.stringify(data,null,2)+"\n");
    };
    const setText=(path:string,value:string)=>{
        const base=changes.get(path)??project.sourceFiles![path];
        if(base===undefined)throw new Error("Missing editable source: "+path);
        if(base!==project.sourceFiles![path])throw new Error("Multiple operations target the same prose file: "+path);
        changes.set(path,value);
    };
    for(const op of spec.operations){
        if(op.type==="set_character_default_look"){
            const asset=own(project.assets,op.characterId);
            if(!asset||asset.kind!=="character")throw new Error("Unknown character: "+op.characterId);
            if(!own(asset.looks,op.lookId))throw new Error("Unknown look "+op.lookId+" for "+op.characterId);
            setJson("assets/characters/"+op.characterId+"/asset.json",data=>{data.defaultLook=op.lookId;});
        }else if(op.type==="set_episode_character_look"){
            const episode=own(project.episodes,op.episodeId),asset=own(project.assets,op.characterId);
            if(!episode||!asset||asset.kind!=="character")throw new Error("Unknown episode or character");
            if(!own(asset.looks,op.lookId))throw new Error("Unknown look "+op.lookId+" for "+op.characterId);
            setJson("episodes/"+op.episodeId+"/episode.json",data=>{
                data.defaults={...data.defaults,cast:{...data.defaults?.cast,[op.characterId]:{lookId:op.lookId}}};
            });
        }else if(op.type==="set_clip_prompt"){
            const episode=own(project.episodes,op.episodeId);
            if(!episode||!Object.hasOwn(episode.prompts,op.clipId))throw new Error("Unknown episode or Clip: "+op.episodeId+"/"+op.clipId);
            setText("episodes/"+op.episodeId+"/prompts/"+op.clipId+".md",op.prompt);
        }else if(op.type==="set_scene_environment"){
            const target=own(project.assets,op.assetId);
            if(!target||target.kind!=="scene")throw new Error("Unknown scene asset: "+op.assetId);
            if(op.lookId!==undefined&&!own(target.looks,op.lookId))throw new Error("Unknown look "+op.lookId+" for "+op.assetId);
            const episodes=op.episodeId?[op.episodeId]:project.project.episodes;
            const targetClips=op.targetIds?new Set(op.targetIds):undefined;
            const targetScenes=op.sceneIds?new Set(op.sceneIds):undefined;
            let matched=0;
            for(const episodeId of episodes){
                const episode=own(project.episodes,episodeId);
                if(!episode)throw new Error("Unknown episode: "+episodeId);
                for(const sceneId of episode.scenes){
                    if(targetScenes&&!targetScenes.has(sceneId))continue;
                    const scene=episode.sceneRecords[sceneId],file="episodes/"+episodeId+"/scenes/"+sceneId+".json";
                    const scoped=new Set(scene.clips.filter(clip=>!targetClips||targetClips.has(clip.id)).flatMap(clip=>clip.shotIds));
                    let hit=0;
                    const shots=scene.shots.map(shot=>{
                        if(!scoped.has(shot.id)||shot.scene?.assetId!==op.sceneId)return shot;
                        hit++;
                        return {...shot,scene:{...shot.scene,assetId:op.assetId,...(op.lookId===undefined?{}:{lookId:op.lookId})}};
                    });
                    if(!hit)continue;
                    matched+=hit;
                    setJson(file,data=>{
                        data.shots=shots;
                        if(Array.isArray(data.clips))data.clips=data.clips.map((clip:any)=>!Array.isArray(clip.pictureOrder)?clip:{...clip,
                            pictureOrder:clip.pictureOrder.map((slot:any)=>slot.assetId===op.sceneId&&slot.purpose==="environment"
                                ?{...slot,assetId:op.assetId}:slot)});
                    });
                }
            }
            if(!matched)throw new Error("No shot uses scene "+op.sceneId+" in the requested scope");
        }
    }
    return changes;
}

export function previewFolderEditPlan(root:string,input:unknown) {
    const spec=parseSpec(input);
    const project=readFolderProject(root,{includeSourceFiles:true});
    const sourceChanges=computeSourceChanges(project,spec);
    const changes=[...sourceChanges].map(([path,after])=>({path,beforeSha256:project.inputHashes[path],after}));
    const plan=buildFolderEditPlan(project.inputHashes,changes);
    const overrides=Object.fromEntries(sourceChanges);
    const before=resolveFolderReferences(project),after=resolveFolderReferences(readFolderProject(root,{textOverrides:overrides}));
    const directPrompts=new Set([...sourceChanges.keys()].filter(path=>/^episodes\/[^/]+\/prompts\/[^/]+\.md$/.test(path))
        .map(path=>{const parts=path.split("/");return parts[1]+"/"+parts[3].replace(/\.md$/,"");}));
    const affected=new Set<string>(),referenceChanged=new Set<string>();
    for(let i=0;i<before.length;i++){
        const old=before[i],current=after[i];
        const key=current.episodeId+"/"+current.clipId;
        if(canonicalProduction(old.references)!==canonicalProduction(current.references)){
            referenceChanged.add(key);affected.add(key);
        }
        if(directPrompts.has(key))affected.add(key);
    }
    let preservedPinned=0,preservedOffscreen=0,retainedSelections=0,promptReviewClips=0,referenceIssues=0;
    for(const current of after){
        const key=current.episodeId+"/"+current.clipId;
        referenceIssues+=current.issues.length;
        preservedPinned+=current.uses.filter(use=>["shot","clip","scene","episode"].includes(use.authority)).length;
        preservedOffscreen+=current.uses.filter(use=>use.presentation==="offscreen").length;
        if(!affected.has(key))continue;
        if(Object.hasOwn(project.episodes[current.episodeId].selections,current.clipId))retainedSelections++;
        if(referenceChanged.has(key)||directPrompts.has(key)){
            try{if(compileFolderPrompt(project,current.episodeId,current.clipId,after).warnings.length)promptReviewClips++;}
            catch{promptReviewClips++;}
        }
    }
    const impact={episodeCount:new Set([...affected].map(key=>key.split("/")[0])).size,
        clipCount:affected.size,fileCount:changes.length,preservedPinned,preservedOffscreen,retainedSelections,promptReviewClips,
        referenceIssues,unchangedClips:after.length-affected.size};
    return {version:1 as const,projectId:project.project.id,operations:spec.operations,impact,plan,mediaSubmitted:false as const};
}

/** Preview must be recomputed from the live project so a stale plan can never
 * bypass the current dependency basis or changed prompt content. */
export function verifiedFolderEditPlan(root:string,input:unknown):FolderEditPlan {
    const preview=previewFolderEditPlan(root,input);
    const raw=input as Record<string,any>;
    const candidate=raw?.plan??raw;
    if(!candidate||candidate.id!==preview.plan.id||canonicalProduction(candidate.changes)!==canonicalProduction(preview.plan.changes))
        throw new Error("Edit plan is stale or does not match the reviewed operations; preview again");
    return preview.plan;
}

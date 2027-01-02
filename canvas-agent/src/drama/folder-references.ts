import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
    folderAssetRelativePath, resolveFolderPath, type FolderAsset, type FolderClip, type FolderEpisode,
    type FolderProject, type FolderScene, type FolderShot, type FolderLook,
} from "./folder-project.js";
import { buildFolderEditPlan, type FolderEditPlan } from "./folder-transactions.js";
import { folderIdPattern } from "./folder-id.js";

// `{{character:陆沉.body@look}}`: an asset or look identity may be any folder id.
const semanticReference=new RegExp("^(character|scene|prop):("+folderIdPattern+")(?:\\.([A-Za-z]+))?(?:@("+folderIdPattern+"))?$","u");
import { mapH3PromptOutsideDialogue } from "../canvas/h3-subject-map.js";
import { roleForPicturePurposes, type ReferenceRole } from "../canvas/reference-contract.js";
import { canonicalProduction } from "./production-canonical.js";
import { renderFolderPromptTiming } from "./folder-prompt-timing.js";
import { resolveSubjectPictureBindingIds } from "./production-contract.js";

type AssetKind = FolderAsset["kind"];
type AssetRef = {assetId:string;lookId?:string};
type LookAuthority = "shot" | "clip" | "scene" | "episode" | "asset";
type PicturePurpose = "identity" | "body" | "environment" | "prop";
export type FolderPicture = {
    picture:number; assetId:string; kind:AssetKind; name:string; lookId:string;
    purpose:PicturePurpose; role:ReferenceRole; file:string; sha256:string; shotIds:string[];
};
type FolderReferenceUse = {assetId:string;kind:AssetKind;shotId:string;lookId:string;authority:LookAuthority;presentation:"visible"|"offscreen"};
export type FolderClipReferences = {
    episodeId:string;sceneId:string;clipId:string;references:FolderPicture[];
    uses:FolderReferenceUse[];issues:{code:string;assetId:string;shotId:string;message:string}[];
};
export type FolderLookRequest = {assetId:string;lookId:string;episodeId?:string};
export type FolderLookPreview = FolderLookRequest & {
    previousLookId:string;scope:"asset"|"episode";affected: {episodeId:string;sceneId:string;clipId:string;before:FolderPicture[];after:FolderPicture[];promptReviewRequired:boolean;promptReviewReasons:string[];selectedMediaRetained:boolean}[];
    unchanged: {episodeId:string;sceneId:string;clipId:string;reason:"overridden"|"offscreen"|"unrelated"|"unchanged"}[];
    blockers: {episodeId:string;sceneId:string;clipId:string;issues:FolderClipReferences["issues"]}[];
    sourceFile:string;plan:FolderEditPlan|null;
};

const own = <T>(values:Readonly<Record<string,T>>|undefined,key:string):T|undefined =>
    values && Object.hasOwn(values,key) ? values[key] : undefined;

/** Formal precedence; unknown explicitly authored IDs fail closed, never fall
 * back to a different actor/look. No filename, spelling or name heuristics. */
export function resolveFolderLook(asset:FolderAsset,ref:AssetRef,clip:FolderClip,scene:FolderScene,episode:FolderEpisode):{lookId:string;authority:LookAuthority;look:FolderLook}{
    const options: Array<[LookAuthority,string|undefined]> = [
        ["shot",ref.lookId],["clip",own(clip.cast,asset.id)?.lookId],["scene",own(scene.cast,asset.id)?.lookId],
        ["episode",own(episode.defaults?.cast,asset.id)?.lookId],["asset",asset.defaultLook],
    ];
    for (const [authority,lookId] of options) {
        if(lookId===undefined) continue;
        const look=own(asset.looks,lookId);
        if(!look) throw new Error("Unknown "+authority+" look for "+asset.id+": "+lookId);
        return {lookId,authority,look};
    }
    throw new Error("No look for asset "+asset.id);
}

function pictureSources(kind:AssetKind,look:FolderLook):Array<{purpose:PicturePurpose;path:string}> {
    if(kind==="scene"||kind==="prop"){
        return look.main ? [{purpose:kind==="scene"?"environment":"prop",path:look.main}] : [];
    }
    // A portrait is the preferred identity reference. When no portrait/main
    // exists, the single full-body image is usable as identity without being
    // duplicated just to create a second purpose slot.
    const identity=look.portrait??look.main??look.fullbody;
    const pictures:Array<{purpose:PicturePurpose;path:string}>=[];
    if(identity) pictures.push({purpose:"identity",path:identity});
    if(look.fullbody && (look.portrait!==undefined||look.main!==undefined)) pictures.push({purpose:"body",path:look.fullbody});
    return pictures;
}

const categories=["scene","character","prop"] as const;
function referencesInShot(shot:FolderShot,kind:AssetKind):Array<{ref:AssetRef;presentation:"visible"|"offscreen"}>{
    if(kind==="scene")return shot.scene?[{ref:shot.scene,presentation:"visible"}]:[];
    if(kind==="prop")return (shot.props??[]).map(ref=>({ref,presentation:"visible"}));
    return shot.characters.map(ref=>({ref,presentation:ref.presentation}));
}

/** Pure projection of the validated immutable snapshot. Match the existing
 * production category order, and preserve authored identities even when
 * two distinct purposes/assets/look IDs happen to use identical media bytes. */
export function resolveFolderReferences(project:FolderProject):FolderClipReferences[]{
    const result:FolderClipReferences[]=[];
    for(const episodeId of project.project.episodes){
        const episode=project.episodes[episodeId];
        for(const sceneId of episode.scenes){
            const scene=episode.sceneRecords[sceneId],shots=new Map(scene.shots.map(shot=>[shot.id,shot]));
            for(const clip of scene.clips){
                const references=new Map<string,FolderPicture>(),uses:FolderReferenceUse[]=[],issues:FolderClipReferences["issues"]=[];
                for(const kind of categories)for(const shotId of clip.shotIds){
                    const shot=shots.get(shotId);
                    if(!shot)throw new Error("Unknown shot: "+shotId);
                    for(const {ref,presentation} of referencesInShot(shot,kind)){
                        const asset=own(project.assets,ref.assetId);
                        if(!asset||asset.kind!==kind)throw new Error("Unknown "+kind+" asset "+ref.assetId);
                        const {lookId,authority,look}=resolveFolderLook(asset,ref,clip,scene,episode);
                        uses.push({assetId:asset.id,kind,shotId,lookId,authority,presentation});
                        if(presentation==="offscreen")continue;
                        const pictures=pictureSources(kind,look);
                        // Adapt this look to the same purpose/default Picture
                        // contract used by Backend. Folder hierarchy decides
                        // the look; shared production resolver decides slots.
                        const formalBindings=pictures.map((picture,index)=>({id:String(index),provides:[picture.purpose],defaultFor:[picture.purpose]}));
                        const referencePurpose:PicturePurpose[]=kind==="character"
                            ? ["identity",...(pictures.some(p=>p.purpose==="body")?["body" as const]:[])]
                            : [kind==="scene"?"environment":"prop"];
                        const selected=resolveSubjectPictureBindingIds({id:asset.id,kind,pictureBindings:formalBindings},
                            {presentation,referencePurpose});
                        for(const message of selected.issues)issues.push({code:"MISSING_REFERENCE_MEDIA",assetId:asset.id,shotId,
                            message:asset.id+"/"+lookId+": "+message});
                        for(const bindingId of selected.bindingIds){
                            const source=pictures[Number(bindingId)];
                            const file=folderAssetRelativePath(asset)+"/"+source.path,sha256=own(project.inputHashes,file);
                            if(!sha256){
                                issues.push({code:"MISSING_REFERENCE_MEDIA",assetId:asset.id,shotId,message:"Missing validated media: "+file});continue;
                            }
                            const key=JSON.stringify([kind,asset.id,lookId,source.purpose]),existing=references.get(key);
                            if(existing){
                                if(!existing.shotIds.includes(shotId))existing.shotIds.push(shotId);
                                continue;
                            }
                            references.set(key,{picture:references.size+1,assetId:asset.id,name:asset.name,kind,lookId,
                                purpose:source.purpose,role:roleForPicturePurposes([source.purpose],kind==="scene"?"scene":kind==="prop"?"prop":"character_identity"),
                                file,sha256,shotIds:[shotId]});
                        }
                    }
                }
                let ordered=[...references.values()];
                if(clip.pictureOrder){
                    const selected:FolderPicture[]=[],used=new Set<FolderPicture>();
                    for(const slot of clip.pictureOrder){
                        const matches=ordered.filter(r=>r.assetId===slot.assetId&&r.purpose===slot.purpose&&(!slot.lookId||r.lookId===slot.lookId)&&
                            canonicalProduction([...r.shotIds].sort())===canonicalProduction([...slot.shotIds].sort()));
                        if(matches.length!==1||used.has(matches[0])){
                            issues.push({code:"PICTURE_ORDER_CONFLICT",assetId:slot.assetId,shotId:slot.shotIds[0],message:"Explicit Picture order no longer identifies exactly one live slot; review the Clip order"});continue;
                        }
                        selected.push(matches[0]);used.add(matches[0]);
                    }
                    if(used.size!==ordered.length)issues.push({code:"PICTURE_ORDER_CONFLICT",assetId:"",shotId:clip.shotIds[0],message:"Explicit Picture order does not cover every current reference; review the Clip order"});
                    // Never return a partially reordered list as a valid submission.
                    if(!issues.some(i=>i.code==="PICTURE_ORDER_CONFLICT"))ordered=selected.map((r,i)=>({...r,picture:i+1}));
                }
                result.push({episodeId,sceneId,clipId:clip.id,references:ordered,uses,issues});
            }
        }
    }
    return result;
}

export function folderReferenceUsage(project:FolderProject,assetId:string) {
    if(!own(project.assets,assetId))throw new Error("Unknown asset: "+assetId);
    const clips=resolveFolderReferences(project).filter(clip=>clip.uses.some(use=>use.assetId===assetId)).map(clip=>({
        episodeId:clip.episodeId,sceneId:clip.sceneId,clipId:clip.clipId,
        uses:clip.uses.filter(use=>use.assetId===assetId),references:clip.references.filter(ref=>ref.assetId===assetId),
        issues:clip.issues.filter(issue=>issue.assetId===assetId),
    }));
    return {assetId,clips,visibleClips:clips.filter(clip=>clip.uses.some(use=>use.presentation==="visible")).length,
        offscreenOnlyClips:clips.filter(clip=>clip.uses.every(use=>use.presentation==="offscreen")).length};
}

const lookupPurpose=(kind:AssetKind,purpose:string|undefined):PicturePurpose|undefined=>{
    if(kind==="character"){
        if(!purpose||purpose==="identity"||purpose==="portrait")return "identity";
        if(purpose==="body"||purpose==="fullbody")return "body";
    } else if(kind==="scene" && (!purpose||purpose==="environment"||purpose==="main"))return "environment";
    else if(kind==="prop" && (!purpose||purpose==="prop"||purpose==="main"))return "prop";
    return undefined;
};

/** Replace only explicitly tagged stable IDs outside literal dialogue.
 * An asset with two looks in one Clip needs a look qualifier: .identity@look.
 * No guess based on description or on previous Picture ordinals. */
export function compileFolderPrompt(project:FolderProject,episodeId:string,clipId:string, resolved?:readonly FolderClipReferences[]){
    const episode=own(project.episodes,episodeId);
    const source=own(episode?.prompts,clipId);
    if(source===undefined)throw new Error("Unknown clip: "+episodeId+"/"+clipId);
    const clip=(resolved??resolveFolderReferences(project)).find(row=>row.episodeId===episodeId&&row.clipId===clipId);
    if(!clip)throw new Error("Unknown clip: "+episodeId+"/"+clipId);
    return compileResolvedFolderPrompt(project,source,clip);
}

function compileResolvedFolderPrompt(project:FolderProject,source:string,clip:FolderClipReferences){
    const timing=renderFolderPromptTiming(project,clip.episodeId,clip.clipId,source);
    if(clip.issues.length)throw new Error(clip.issues.map(issue=>issue.message).join("\n"));
    const semanticTag=/\{\{([^{}\r\n]*)\}\}/gu;
    let hasNumberedPictures=false,hasSemanticTags=false;
    const compiledPrompt=mapH3PromptOutsideDialogue(timing.text,part=>{
        if(/<Picture\s*\d+>/iu.test(part))hasNumberedPictures=true;
        const result=part.replace(semanticTag,(_tag:string,value:string)=>{
            hasSemanticTags=true;
            const m=semanticReference.exec(value);
            if(!m)throw new Error("Invalid semantic reference: "+value);
            const [,kind,id,rawPurpose,lookId]=m,purpose=lookupPurpose(kind as AssetKind,rawPurpose);
            if(!purpose)throw new Error("Unknown reference purpose: "+value);
            const matches=clip.references.filter(ref=>ref.kind===kind&&ref.assetId===id&&ref.purpose===purpose&&(!lookId||lookId===ref.lookId));
            if(matches.length!==1)throw new Error((matches.length?"Ambiguous":"Unmapped")+" semantic reference: "+value+(matches.length?"; specify @lookId":""));
            return "<Picture "+matches[0].picture+">";
        });
        if(/\{\{|\}\}/u.test(result))throw new Error("Unclosed semantic reference");
        return result;
    });
    return {episodeId:clip.episodeId,clipId:clip.clipId,compiledPrompt,references:clip.references,
        // Explicitly state that legacy numeric references were preserved; no
        // automatic source-text inference or claim of semantic consistency.
        warnings:[...timing.warnings,...(hasNumberedPictures?["Authored numeric Picture references were preserved; review them if reference order changes."]:[]),
            ...(!hasSemanticTags&&clip.references.length?["No stable semantic reference declarations; reference-to-text consistency must be reviewed."]:[])]};
}

/** Validate resolved media + explicit semantic tags once per Clip; no model
 * calls, prose interpretation, or repeated entire-project reference scans. */
export function validateFolderReferences(project:FolderProject) {
    return resolveFolderReferences(project).map(clip=>{
        const source=project.episodes[clip.episodeId].prompts[clip.clipId];
        try{
            const {warnings,compiledPrompt}=compileResolvedFolderPrompt(project,source,clip);
            mapH3PromptOutsideDialogue(compiledPrompt,part=>{
                for(const tag of part.matchAll(/<Picture\s*(\d+)>/giu))
                    if(Number(tag[1])<1||Number(tag[1])>clip.references.length)throw Error("Prompt refers to an absent Picture "+tag[1]);
                return part;
            });
            return {...clip,warnings};
        }catch(error){
            const message=error instanceof Error?error.message:String(error);
            return {...clip,issues:clip.issues.length?clip.issues:[{code:"PROMPT_REFERENCE_INVALID",assetId:"",shotId:"",message}],warnings:[] as string[]};
        }
    });
}

function signature(refs:FolderPicture[]){
    return canonicalProduction(refs.map(({picture,assetId,kind,lookId,purpose,sha256,shotIds})=>({picture,assetId,kind,lookId,purpose,sha256,shotIds})));
}

/** One source update only. Preview never writes, runs models, rewrites
 * authored prose, or changes archived video selection. All observed files,
 * including actual media bytes, form the plan's optimistic CAS precondition. */
export function previewFolderLook(project:FolderProject,input:FolderLookRequest):FolderLookPreview{
    const asset=own(project.assets,input.assetId);
    if(!asset)throw new Error("Unknown asset: "+input.assetId);
    if(!own(asset.looks,input.lookId))throw new Error("Unknown look: "+input.lookId);
    const episode=input.episodeId===undefined?undefined:own(project.episodes,input.episodeId);
    if(input.episodeId!==undefined&&!episode)throw new Error("Unknown episode: "+input.episodeId);
    if(episode?.archivedAt)throw Error("分集已归档，只读；请先取消归档："+episode.id);
    if(episode&&asset.kind!=="character")throw new Error("Episode cast overrides apply only to characters");
    const previousLookId=own(episode?.defaults?.cast,asset.id)?.lookId??asset.defaultLook;
    const sourceFile=episode?"episodes/"+episode.id+"/episode.json":folderAssetRelativePath(asset)+"/asset.json";
    const sourceHash=own(project.inputHashes,sourceFile);
    if(!sourceHash)throw new Error("Missing source fingerprint: "+sourceFile);
    // Reuse the original JSON object for the one changed source, preserving
    // unknown creative extension fields rather than serializing the derived
    // episode aggregate or dropping them via schema normalization.
    const sourceBytes=readFileSync(resolveFolderPath(project.root,sourceFile));
    if(createHash("sha256").update(sourceBytes).digest("hex")!==sourceHash)throw new Error("Source changed since preview read: "+sourceFile);
    const originalSource=JSON.parse(sourceBytes.toString("utf8"));
    let nextProject:FolderProject,afterSource:unknown;
    const explicit=episode?own(episode.defaults?.cast,asset.id)?.lookId:asset.defaultLook;
    if(episode){
        const nextEpisode={...episode,defaults:{...episode.defaults,cast:{...episode.defaults?.cast,[asset.id]:{...own(episode.defaults?.cast,asset.id),lookId:input.lookId}}}};
        nextProject={...project,episodes:{...project.episodes,[episode.id]:nextEpisode}};
        afterSource={...originalSource,defaults:{...originalSource.defaults,cast:{...originalSource.defaults?.cast,
            [asset.id]:{...own<Record<string,unknown>>(originalSource.defaults?.cast,asset.id),lookId:input.lookId}}}};
    }else{
        const nextAsset={...asset,defaultLook:input.lookId};
        nextProject={...project,assets:{...project.assets,[asset.id]:nextAsset}};
        afterSource={...originalSource,defaultLook:input.lookId};
    }
    const affected:FolderLookPreview["affected"]=[],unchanged:FolderLookPreview["unchanged"]=[],blockers:FolderLookPreview["blockers"]=[];
    const before=resolveFolderReferences(project),after=resolveFolderReferences(nextProject);
    for(let i=0;i<before.length;i++){
        const old=before[i],next=after[i],key={episodeId:old.episodeId,sceneId:old.sceneId,clipId:old.clipId};
        if(episode&&old.episodeId!==episode.id)continue;
        if(signature(old.references)!==signature(next.references)){
            const source=project.episodes[old.episodeId].prompts[old.clipId],promptReviewReasons:string[]=[];
            if(source?.trim()){
                promptReviewReasons.push("Reference images changed; verify described appearance/wardrobe against the new media.");
                try{
                    promptReviewReasons.push(...compileResolvedFolderPrompt(nextProject,source,next).warnings);
                } catch(error){
                    // Explicitly report affected prompt failures and keep the
                    // edit-only change available; execution must separately
                    // pass reference validation. Never rewrite authored prose.
                    promptReviewReasons.push("Prompt reference blocked: "+(error instanceof Error?error.message:String(error)));
                }
            }
            affected.push({...key,before:old.references,after:next.references,
                promptReviewRequired:promptReviewReasons.length>0,promptReviewReasons,
                selectedMediaRetained:Object.hasOwn(project.episodes[old.episodeId].selections,old.clipId)});
        }else{
            const uses=old.uses.filter(use=>use.assetId===asset.id);
            const visible=uses.filter(use=>use.presentation==="visible");
            const locked=visible.length>0&&visible.every(use=>episode?["shot","clip","scene"].includes(use.authority):use.authority!=="asset");
            unchanged.push({...key,reason:!uses.length?"unrelated":!visible.length?"offscreen":locked?"overridden":"unchanged"});
        }
        if(signature(old.references)!==signature(next.references)&&project.episodes[old.episodeId].archivedAt)
            blockers.push({...key,issues:[{code:"EPISODE_ARCHIVED",assetId:asset.id,shotId:"",message:"分集已归档，参考图保持不变："+old.episodeId}]});
        if(signature(old.references)!==signature(next.references)&&project.episodes[old.episodeId].sceneRecords[old.sceneId].clips.find(c=>c.id===old.clipId)?.inputLocked===true)
            blockers.push({...key,issues:[{code:"INPUT_LOCKED",assetId:asset.id,shotId:"",message:"段输入已锁定，请先解锁："+old.clipId}]});
        const newLookUses=next.uses.some(use=>use.assetId===asset.id&&use.presentation==="visible"&&use.lookId===input.lookId &&
            (episode?use.authority==="episode":use.authority==="asset"));
        const issues=next.issues.filter(issue=>issue.assetId===asset.id||issue.code==="PICTURE_ORDER_CONFLICT");
        if(newLookUses&&issues.length)blockers.push({...key,issues});
    }
    const changes=explicit===input.lookId?[]:[{path:sourceFile,beforeSha256:sourceHash,after:JSON.stringify(afterSource,null,2)+"\n"}];
    const plan=blockers.length?null:buildFolderEditPlan(project.inputHashes,changes);
    return {...input,previousLookId,scope:episode?"episode":"asset",affected,unchanged,blockers,sourceFile,plan};
}

// Exporting a digest of the resolved projection makes it possible to compare
// plans/receipts without transferring the entire collection of reference rows.
export const folderReferenceFingerprint=(project:FolderProject)=>createHash("sha256")
    .update(canonicalProduction(resolveFolderReferences(project))).digest("hex");

export type FolderSceneRequest = {episodeId:string;sceneId:string;assetId:string;lookId?:string;targetIds?:string[]};
/** Replace only the environment reference on the exact shots of one authored
 * scene file. Explicit Clip IDs are checked against the episode and scene.
 * This deliberately never changes narrative scene identity or Prompt text. */
export function previewFolderScene(project:FolderProject,request:FolderSceneRequest){
    const episode=own(project.episodes,request.episodeId),existing=own(episode?.sceneRecords,request.sceneId);
    if(!episode||!existing)throw Error("Unknown episode or narrative scene");
    if(episode.archivedAt)throw Error("分集已归档，只读；请先取消归档："+episode.id);
    const asset=own(project.assets,request.assetId);
    if(!asset||asset.kind!=="scene")throw Error("Expected an exact scene asset");
    if(request.lookId!==undefined&&!own(asset.looks,request.lookId))throw Error("Unknown scene look");
    const targetIds=request.targetIds??existing.clips.map(clip=>clip.id);
    if(!targetIds.length||new Set(targetIds).size!==targetIds.length||targetIds.some(id=>!existing.clips.some(clip=>clip.id===id)))
        throw Error("Every target must be a unique stable Clip ID within the selected narrative scene; use separate plans for separate scene files");
    const targets=new Set(targetIds),shotIds=new Set(existing.clips.filter(clip=>targets.has(clip.id)).flatMap(clip=>clip.shotIds));
    const sourceFile="episodes/"+episode.id+"/scenes/"+existing.id+".json",sourceHash=own(project.inputHashes,sourceFile);
    const sourceBytes=readFileSync(resolveFolderPath(project.root,sourceFile));
    if(createHash("sha256").update(sourceBytes).digest("hex")!==sourceHash)throw Error("Scene source changed since preview read");
    const originalSource=JSON.parse(sourceBytes.toString("utf8")) as FolderScene;
    const changedShotIds:string[]=[];
    const shots=originalSource.shots.map(shot=>{
        if(!shotIds.has(shot.id))return shot;
        const {assetId:_oldAsset,lookId:_oldLook,...metadata}=shot.scene??{};
        const scene={...metadata,assetId:asset.id,...(request.lookId===undefined?{}:{lookId:request.lookId})};
        if(canonicalProduction(shot.scene??null)===canonicalProduction(scene))return shot;
        changedShotIds.push(shot.id);
        return {...shot,scene};
    });
    const afterSource={...originalSource,shots,clips:originalSource.clips.map(clip=>!targets.has(clip.id)||!clip.pictureOrder?clip:{...clip,
        pictureOrder:clip.pictureOrder.map(slot=>slot.purpose==="environment"?{...slot,assetId:asset.id}:slot)})};
    const next={...project,episodes:{...project.episodes,[episode.id]:{...episode,sceneRecords:{...episode.sceneRecords,[existing.id]:afterSource}}}};
    const before=resolveFolderReferences(project),after=resolveFolderReferences(next);
    const affected:FolderLookPreview["affected"]=[],blockers:FolderLookPreview["blockers"]=[];
    for(let i=0;i<before.length;i++){
        const old=before[i],current=after[i];
        if(old.episodeId!==episode.id||old.sceneId!==existing.id||!targets.has(old.clipId))continue;
        const key={episodeId:old.episodeId,sceneId:old.sceneId,clipId:old.clipId};
        const issues=current.issues.filter(issue=>issue.assetId===asset.id||issue.code==="PICTURE_ORDER_CONFLICT");
        if(issues.length)blockers.push({...key,issues});
        if(signature(old.references)===signature(current.references)&&!existing.clips.find(c=>c.id===old.clipId)?.shotIds.some(id=>changedShotIds.includes(id)))continue;
        if(existing.clips.find(c=>c.id===old.clipId)?.inputLocked===true)
            blockers.push({...key,issues:[{code:"INPUT_LOCKED",assetId:asset.id,shotId:"",message:"段输入已锁定，请先解锁："+old.clipId}]});
        const promptReviewReasons=["Environment reference changed; verify authored scene descriptions against the new picture."];
        try{
            promptReviewReasons.push(...compileResolvedFolderPrompt(next,episode.prompts[old.clipId],current).warnings);
        }catch(error){promptReviewReasons.push("Prompt reference blocked: "+(error instanceof Error?error.message:String(error)));}
        affected.push({...key,before:old.references,after:current.references,promptReviewRequired:true,promptReviewReasons,
            selectedMediaRetained:Object.hasOwn(episode.selections,old.clipId)});
    }
    const changes=changedShotIds.length?[{path:sourceFile,beforeSha256:sourceHash,after:JSON.stringify(afterSource,null,2)+"\n"}]:[];
    const plan=blockers.length?null:buildFolderEditPlan(project.inputHashes,changes);
    return {...request,targetIds,sourceFile,affected,changedShotIds,blockers,plan,mediaSubmitted:false as const};
}

export function auditFolderReferences(project:FolderProject,episodeId:string,detail=false,targetIds?:string[]){
    const episode=own(project.episodes,episodeId);
    if(!episode)throw Error("Unknown episode: "+episodeId);
    const scoped=validateFolderReferences(project).filter(clip=>clip.episodeId===episodeId);
    if(targetIds&&(!targetIds.length||new Set(targetIds).size!==targetIds.length||targetIds.some(id=>!scoped.some(clip=>clip.clipId===id))))throw Error("Unknown or duplicate stable Clip ID");
    const clips=scoped.filter(clip=>!targetIds||targetIds.includes(clip.clipId));
    const issues=clips.flatMap(clip=>clip.issues.map(issue=>({...issue,clipId:clip.clipId,sceneId:clip.sceneId})));
    return {episodeId,ok:!issues.length,clips:clips.length,issues,summary:{formalClips:clips.length,formalShots:new Set(clips.flatMap(c=>episode.sceneRecords[c.sceneId].clips.find(row=>row.id===c.clipId)!.shotIds)).size,
        resolvedClips:clips.filter(c=>!c.issues.length).length,promptReviewClips:clips.filter(c=>c.warnings.length>0).length,selectedClips:clips.filter(c=>Object.hasOwn(episode.selections,c.clipId)).length,issueCount:issues.length},...(detail?{details:clips}:{}),mediaSubmitted:false as const};
}

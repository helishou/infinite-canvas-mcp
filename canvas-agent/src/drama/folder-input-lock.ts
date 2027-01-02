import {canonicalProduction} from "./production-canonical.js";
import {folderSavedVideoModel,folderSavedVideoSize,type FolderProject} from "./folder-project.js";
import {resolveFolderReferences,compileFolderPrompt,type FolderClipReferences} from "./folder-references.js";

/** Cooperative formal file-edit boundary. Locks do not prevent a direct OS
 * editor from changing the files, and never certify a previously selected video.
 * Compare authored inputs and their effective projection; selection/history and
 * display flags deliberately do not participate. Invalid prompts can be locked
 * too: equality is checked using raw source, resolved references and the actual
 * compile result/error, without pretending that the prompt is executable. */
export function assertFolderInputLocks(before:FolderProject,after:FolderProject){
    const locked=Object.values(before.episodes).flatMap(ep=>ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.filter(clip=>clip.inputLocked===true).map(clip=>({episodeId:ep.id,clipId:clip.id}))));
    if(!locked.length)return;
    const beforeRefs=resolveFolderReferences(before),afterRefs=resolveFolderReferences(after);
    const inputs=(project:FolderProject,epId:string,clipId:string,refs:FolderClipReferences[])=>{
        const ep=project.episodes[epId],scene=ep&&Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId)),clip=scene?.clips.find(c=>c.id===clipId);
        if(!ep||!scene||!clip)return;
        const {archived,archivedAt,inputLocked,inputLockedAt,...authored}=clip;
        const row=refs.find(r=>r.episodeId===epId&&r.clipId===clipId);
        let compiled:unknown;
        try{compiled=compileFolderPrompt(project,epId,clipId,row?[row]:[]);}catch(error){compiled={error:error instanceof Error?error.message:String(error)};}
        return {clip,signature:canonicalProduction({sceneId:scene.id,authored,shots:clip.shotIds.map(id=>scene.shots.find(s=>s.id===id)),prompt:ep.prompts[clipId],
            incoming:ep.boundaries?.filter(b=>b.to===clipId)??[],fps:[ep.fps_num,ep.fps_den],model:folderSavedVideoModel(project,epId,clipId),size:folderSavedVideoSize(project,epId,clipId),
            references:row?.references,issues:row?.issues,compiled})};
    };
    const blocked:string[]=[];
    for(const {episodeId,clipId} of locked){
        const prior=inputs(before,episodeId,clipId,beforeRefs)!,next=inputs(after,episodeId,clipId,afterRefs);
        // Only an explicit false is an unlock. Replacing an entire scene with
        // an old record that omits the flag must not erase a protected Clip.
        if(next?.clip.inputLocked===false)continue;
        if(next?.clip.inputLocked!==true||prior.signature!==next.signature)blocked.push(episodeId+"/"+clipId);
    }
    if(blocked.length)throw Error("段输入已锁定，请先解锁再修改："+blocked.join(", "));
}

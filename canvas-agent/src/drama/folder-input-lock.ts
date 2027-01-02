import {resolveDirectingRules} from "./directing-rules.js";
import {canonicalProduction} from "./production-canonical.js";
import {folderAssetRelativePath,folderSavedVideoModel,folderSavedVideoSize,type FolderProject} from "./folder-project.js";
import {resolveFolderReferences,compileFolderPrompt,type FolderClipReferences} from "./folder-references.js";

/** Cooperative formal file-edit boundary. Locks do not prevent a direct OS
 * editor from changing the files, and never certify a previously selected video.
 * Compare authored inputs and their effective projection; selection/history and
 * display flags deliberately do not participate. Invalid prompts can be locked
 * too: equality is checked using raw source, resolved references and the actual
 * compile result/error, without pretending that the prompt is executable. */
export function assertFolderInputLocks(before:FolderProject,after:FolderProject){
    const locked=Object.values(before.episodes).flatMap(ep=>ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.filter(clip=>clip.inputLocked===true||clip.archived===true).map(clip=>({episodeId:ep.id,clipId:clip.id}))));
    if(!locked.length)return;
    const archivedIds=new Set(Object.values(before.episodes).flatMap(ep=>ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.filter(c=>c.archived===true).map(c=>JSON.stringify([ep.id,c.id])))));
    const beforeRefs=resolveFolderReferences(before),afterRefs=resolveFolderReferences(after);
    const inputs=(project:FolderProject,epId:string,clipId:string,refs:FolderClipReferences[])=>{
        const ep=project.episodes[epId],scene=ep&&Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId)),clip=scene?.clips.find(c=>c.id===clipId);
        if(!ep||!scene||!clip)return;
        const {archived,archivedAt,inputLocked,inputLockedAt,...authored}=clip;
        const row=refs.find(r=>r.episodeId===epId&&r.clipId===clipId);
        let compiled:unknown;
        try{compiled=compileFolderPrompt(project,epId,clipId,row?[row]:[]);}catch(error){compiled={error:error instanceof Error?error.message:String(error)};}
        return {clip,signature:canonicalProduction({sceneId:scene.id,authored,shots:clip.shotIds.map(id=>scene.shots.find(s=>s.id===id)),prompt:ep.prompts[clipId],
            incoming:archivedIds.has(JSON.stringify([epId,clipId])) ? [] : ep.boundaries?.filter(b=>b.to===clipId)??[],fps:[ep.fps_num,ep.fps_den],model:folderSavedVideoModel(project,epId,clipId),size:folderSavedVideoSize(project,epId,clipId),
            references:row?.references,issues:row?.issues,compiled})};
    };
    const blocked:string[]=[];
    for(const {episodeId,clipId} of locked){
        const prior=inputs(before,episodeId,clipId,beforeRefs)!,next=inputs(after,episodeId,clipId,afterRefs);
        // Only an explicit false is an unlock. Replacing an entire scene with
        // an old record that omits the flag must not erase a protected Clip.
        if(prior.clip.archived===true){
            const {archived,archivedAt,...priorFields}=prior.clip;
            const nextFields=next&&(({archived,archivedAt,...rest})=>rest)(next.clip);
            const priorSelection=before.episodes[episodeId].selections[clipId],nextSelection=after.episodes[episodeId]?.selections[clipId];
            if(!next||prior.signature!==next.signature||canonicalProduction(priorFields)!==canonicalProduction(nextFields)||canonicalProduction(priorSelection??null)!==canonicalProduction(nextSelection??null)
                ||next.clip.archived!==true&&next.clip.archived!==false)throw Error("段已归档，只读；请先取消归档："+episodeId+"/"+clipId);
            if(next.clip.archived===false)continue; // standalone restore, no creative/selection change
            continue;
        }
        if(next?.clip.inputLocked===false)continue;
        if(next?.clip.inputLocked!==true||prior.signature!==next.signature)blocked.push(episodeId+"/"+clipId);
    }
    if(blocked.length)throw Error("段输入已锁定，请先解锁再修改："+blocked.join(", "));
}

/** Read-only episode archives preserve all formal source/selection bytes and
 * effective shared inputs. Global edits may proceed only when they do not
 * change an archived episode; unarchive is a separate atomic action. */
export function assertFolderEpisodeArchives(before:FolderProject,after:FolderProject){
    for(const [id,ep] of Object.entries(before.episodes)){
        const next=after.episodes[id];
        if(next&&canonicalProduction(ep.splitHistory??{})!==canonicalProduction(next.splitHistory??{}))throw Error("拆集历史来源禁止直接修改："+id);
        if(next&&ep.splitOperation&&canonicalProduction(ep.splitOperation)!==canonicalProduction(next.splitOperation))throw Error("拆集操作回执禁止直接修改："+id);
        if(next&&ep.splitOrigin&&canonicalProduction(ep.splitOrigin)!==canonicalProduction(next.splitOrigin))throw Error("拆集来源禁止直接修改："+id);
        if(after.episodes[id]&&ep.archiveOperationId!==after.episodes[id].archiveOperationId)throw Error("请单独使用分集归档或恢复操作："+id);
    }
    const ids=Object.keys(before.episodes).filter(id=>before.episodes[id].archivedAt||after.episodes[id]?.archivedAt);
    if(!ids.length){
        if(Object.values(after.episodes).some(ep=>ep.archivedAt&&!before.episodes[ep.id]))throw Error("Use the explicit episode archive action");
        return;
    }
    const refsBefore=resolveFolderReferences(before),refsAfter=resolveFolderReferences(after);
    const basis=(p:FolderProject,id:string,refs:FolderClipReferences[])=>{
        const ep=p.episodes[id];
        if(!ep)return undefined;
        const ownFiles=Object.entries(p.inputHashes).filter(([file])=>file.startsWith("episodes/"+id+"/")).sort(([a],[b])=>a.localeCompare(b));
        // Legacy positional chapters lack reliable ownership. Preserve the
        // candidate original files until an explicit mapping is established.
        const chapters=ep.sourceText!==undefined?[]:ep.sourceChapterFiles?.map(c=>c.file)??Object.keys(p.inputHashes).filter(f=>/^story\/chapters\/[^/]+\.md$/.test(f));
        const rows=refs.filter(r=>r.episodeId===id),looks=rows.flatMap(r=>r.uses.map(u=>{
            const asset=p.assets[u.assetId];
            const look=asset?.looks[u.lookId];
            return [u.assetId,u.lookId,asset?.name,asset?.kind,look,asset&&look?[look.portrait,look.fullbody,look.main].filter(Boolean).map(file=>p.inputHashes[folderAssetRelativePath(asset)+"/"+file]):[]];
        }));
        return canonicalProduction({ep,ownFiles,chapters:chapters.map(f=>[f,p.inputHashes[f]]),references:rows.map(({uses,...r})=>({...r,uses:uses.map(({authority,...u})=>u)})),looks,
            selectionMedia:Object.values(ep.selections).map(x=>[x.file,p.inputHashes[x.file]]),
            rules:resolveDirectingRules(p.project.directingRules,ep.directingRules).rules,
            settings:ep.scenes.flatMap(s=>ep.sceneRecords[s].clips.map(c=>[c.id,folderSavedVideoModel(p,id,c.id),folderSavedVideoSize(p,id,c.id)]))});
    };
    for(const id of ids){
        if(before.episodes[id]?.archivedAt!==after.episodes[id]?.archivedAt)throw Error("请单独使用分集归档或恢复操作："+id);
        if(basis(before,id,refsBefore)!==basis(after,id,refsAfter))throw Error("分集已归档，只读；请先取消归档："+id);
    }
    if(Object.values(after.episodes).some(ep=>ep.archivedAt&&!before.episodes[ep.id]))throw Error("Use the explicit episode archive action");
}

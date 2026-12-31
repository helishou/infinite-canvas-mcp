import { folderAssetRelativePath, type FolderAsset, type FolderProject } from "./folder-project.js";
import { folderReferenceUsage, resolveFolderReferences, validateFolderReferences } from "./folder-references.js";

/** Explain the exact formal source of each submitted Picture without exposing
 * internal revision/hash machinery to the normal editing workflow. */
export function explainFolderClipReferences(project:FolderProject,episodeId:string,clipId:string) {
    const clip=resolveFolderReferences(project).find(row=>row.episodeId===episodeId&&row.clipId===clipId);
    if(!clip)throw new Error("Unknown episode or Clip: "+episodeId+"/"+clipId);
    const pictures=clip.references.map(ref=>({picture:ref.picture,assetId:ref.assetId,name:ref.name,kind:ref.kind,
        purpose:ref.purpose,role:ref.role,lookId:ref.lookId,
        source:ref.kind==="scene"?"scene":ref.kind==="prop"?"explicit shot prop":"look inheritance",
        authority:[...new Set(clip.uses.filter(use=>use.assetId===ref.assetId&&use.lookId===ref.lookId&&use.presentation==="visible")
            .map(use=>use.authority))],
        shotIds:ref.shotIds,file:ref.file,sha256:ref.sha256}));
    return {projectId:project.project.id,episodeId,sceneId:clip.sceneId,clipId,pictures,
        offscreen:[...new Set(clip.uses.filter(use=>use.presentation==="offscreen").map(use=>use.assetId))],
        issues:clip.issues,mediaSubmitted:false as const};
}

/** Compact, derived Agent-facing project view. Every number is computed from
 * the formal authoring sources; no cached counts, paths or historical guesses. */
export function inspectFolderProject(project:FolderProject,options?:{episodeId?:string;assetId?:string;issuesOnly?:boolean}) {
    const selected=options?.episodeId,assetId=options?.assetId;
    if(selected&&!Object.hasOwn(project.episodes,selected))throw new Error("Unknown episode: "+selected);
    if(assetId&&!Object.hasOwn(project.assets,assetId))throw new Error("Unknown asset: "+assetId);
    if(options?.issuesOnly&&(selected||assetId))throw new Error("--issues cannot be combined with --episode or --asset");
    const clips=validateFolderReferences(project);
    const byEpisode=new Map<string,typeof clips>();
    for(const clip of clips){
        const list=byEpisode.get(clip.episodeId)??[];
        list.push(clip);byEpisode.set(clip.episodeId,list);
    }
    const assetsByKind={character:0,scene:0,prop:0} as Record<FolderAsset["kind"],number>;
    for(const asset of Object.values(project.assets))assetsByKind[asset.kind]++;
    const referenceIssues=clips.flatMap(clip=>clip.issues.map(issue=>({...issue,episodeId:clip.episodeId,sceneId:clip.sceneId,clipId:clip.clipId})));
    const promptReview=clips.filter(clip=>clip.warnings.length>0).map(clip=>({episodeId:clip.episodeId,sceneId:clip.sceneId,clipId:clip.clipId,warnings:clip.warnings}));
    const unreviewedBoundaries=Object.values(project.episodes).flatMap(episode=>(episode.boundaries??[])
        .filter(boundary=>!boundary.reason||!boundary.reason.trim())
        .map(boundary=>({episodeId:episode.id,from:boundary.from,to:boundary.to})));
    const issues={referenceIssues,referenceIssueCount:referenceIssues.length,promptReviewClipCount:promptReview.length,unreviewedBoundaries};
    if(options?.issuesOnly)return {projectId:project.project.id,title:project.project.title,issues,mediaSubmitted:false as const};
    if(assetId){
        const asset=project.assets[assetId],usage=folderReferenceUsage(project,assetId);
        const looks=Object.entries(asset.looks).map(([lookId,look])=>({lookId,
            files:[look.portrait,look.fullbody,look.main].filter((file):file is string=>!!file)
                .map(file=>folderAssetRelativePath(asset)+"/"+file)}));
        return {projectId:project.project.id,title:project.project.title,asset:{id:asset.id,name:asset.name,kind:asset.kind,
            defaultLook:asset.defaultLook,looks},visibleClips:usage.visibleClips,offscreenOnlyClips:usage.offscreenOnlyClips,
            usedByEpisodes:[...new Set(usage.clips.map(clip=>clip.episodeId))],
            clips:usage.clips.map(clip=>({episodeId:clip.episodeId,sceneId:clip.sceneId,clipId:clip.clipId,
                lookIds:[...new Set(clip.uses.map(use=>use.lookId))],authorities:[...new Set(clip.uses.map(use=>use.authority))],
                offscreenOnly:clip.uses.every(use=>use.presentation==="offscreen")})),
            referenceIssueCount:usage.clips.reduce((count,clip)=>count+clip.issues.length,0),mediaSubmitted:false as const};
    }
    if(selected){
        const episode=project.episodes[selected],episodeClips=byEpisode.get(selected)??[];
        const shots=Object.values(episode.sceneRecords).reduce((count,scene)=>count+scene.shots.length,0);
        const selections=Object.keys(episode.selections);
        return {projectId:project.project.id,title:project.project.title,episode:{id:episode.id,title:episode.title,
            formatVersion:project.project.formatVersion,scenes:episode.scenes,clips:episodeClips.length,shots,selections:selections.length,
            boundaries:episode.boundaries??[],defaults:episode.defaults?.cast??{},
            referenceIssueCount:episodeClips.reduce((count,clip)=>count+clip.issues.length,0),
            promptReviewClipCount:episodeClips.filter(clip=>clip.warnings.length>0).length,
            referenceIssues:episodeClips.flatMap(clip=>clip.issues.map(issue=>({...issue,sceneId:clip.sceneId,clipId:clip.clipId}))),
            promptReviewClips:episodeClips.filter(clip=>clip.warnings.length>0).map(clip=>({clipId:clip.clipId,sceneId:clip.sceneId,warnings:clip.warnings})),
            clipList:episodeClips.map(clip=>({clipId:clip.clipId,sceneId:clip.sceneId,referenceCount:clip.references.length,
                issueCount:clip.issues.length,promptReview:clip.warnings.length>0,selected:Object.hasOwn(episode.selections,clip.clipId)}))},
            mediaSubmitted:false as const};
    }
    return {projectId:project.project.id,title:project.project.title,projectMode:"folder",formatVersion:project.project.formatVersion,
        episodes:project.project.episodes.map(id=>({id,title:project.episodes[id].title,clips:(byEpisode.get(id)??[]).length,
            scenes:project.episodes[id].scenes.length,selections:Object.keys(project.episodes[id].selections).length})),
        assets:{characters:assetsByKind.character,scenes:assetsByKind.scene,props:assetsByKind.prop,total:Object.keys(project.assets).length},
        issues:{referenceIssueCount:issues.referenceIssueCount,promptReviewClipCount:issues.promptReviewClipCount,
            unreviewedBoundaryCount:unreviewedBoundaries.length},
        operations:{projectInspect:"project inspect DIR",referenceAudit:"refs audit DIR --episode ID",referenceExplain:"refs explain DIR --episode ID --clip ID"},
        mediaSubmitted:false as const};
}

import type {FolderEpisode,FolderProject} from "./folder-project.js";
import {continuityBoundaryDiagnostics} from "./production-validation.js";

export function folderContinuity(project:FolderProject,episodeId:string){
    const ep=Object.hasOwn(project.episodes,episodeId)?project.episodes[episodeId]:undefined;
    if(!ep)throw Error("Unknown folder episode");
    return folderEpisodeContinuity(ep);
}

export function folderEpisodeContinuity(ep:FolderEpisode){
    const segments=ep.scenes.flatMap(id=>ep.sceneRecords[id].clips.map(c=>({id:c.id})));
    const boundaries=ep.boundaries??[];
    const diagnostics=continuityBoundaryDiagnostics({source:{segments},boundaries},"generate");
    const rows=segments.slice(1).map((s,i)=>{
        const from=segments[i].id,to=s.id,matching=boundaries.filter(b=>b.from===from&&b.to===to);
        const findings=diagnostics.filter(d=>d.targetId===from&&d.code!=="NON_ADJACENT_CONTINUITY_BOUNDARY");
        const decision=matching.length===1&&!findings.length?matching[0]:null;
        const needsContext=matching.some(b=>b.tailFrame||b.motionContext||b.videoContinuation===true);
        return {from,to,decision,status:decision?(needsContext?"continuation":"cut"):findings.some(d=>d.code!=="MISSING_CONTINUITY_BOUNDARY")?"conflict":"unreviewed",
            // Missing old decisions are warnings, never a fabricated cut.
            // A known dependency or conflicting declaration must not silently
            // downgrade to independent reference-only generation.
            executionBlocked:needsContext||findings.some(d=>d.code!=="MISSING_CONTINUITY_BOUNDARY"),findings};
    });
    const orphaned=diagnostics.filter(d=>d.code==="NON_ADJACENT_CONTINUITY_BOUNDARY");
    return {episodeId:ep.id,rows,orphaned,diagnostics,mediaSubmitted:false};
}

export function assertFolderContinuityExecutable(project:FolderProject,episodeId:string,clipId:string,options?:{allowTailFrame?:boolean}){
    const report=folderContinuity(project,episodeId);
    const incoming=report.rows.find(r=>r.to===clipId);
    const ep=project.episodes[episodeId];
    const invalidIncoming=ep.boundaries?.some(b=>b.to===clipId&&!report.rows.some(r=>r.from===b.from&&r.to===b.to));
    const explicitTail=options?.allowTailFrame&&incoming?.decision?.tailFrame===true&&!incoming.decision.motionContext&&!incoming.decision.videoContinuation&&!incoming.findings.length;
    if(incoming?.executionBlocked&&!explicitTail||invalidIncoming||report.orphaned.some(d=>d.targetId===clipId))
        throw Error("FOLDER_CONTINUITY_REVIEW_REQUIRED: "+(incoming?incoming.from+" → "+incoming.to:clipId)+". Independent execution cannot consume this continuation or conflicting decision.");
}

import { folderExecutionHash, folderClipInput, readFolderHistory, folderTailBasisMatches } from "./folder-execution.js";
import { folderContinuity } from "./folder-continuity.js";
import type { FolderProject } from "./folder-project.js";
import { resolveFolderReferences, type FolderClipReferences } from "./folder-references.js";

/** The current folder executor accepts at most 64 exact requests per plan.
 * Offline grouping is advisory; every group still requires its own reviewed
 * model/workflow preview before admission. */
export const folderBatchRequestLimit=64;
export function folderBatchChunks(clipIds: readonly string[]):string[][] {
    const chunks:string[][]=[];
    for(let i=0;i<clipIds.length;i+=folderBatchRequestLimit)
        chunks.push(clipIds.slice(i,i+folderBatchRequestLimit));
    return chunks;
}

type SelectionEvidence="missing-selection"|"missing-execution-receipt"|"selection-evidence-mismatch"|"source-input-changed"|"portable-receipt-current";
export type FolderDependencyRow={
    clipId:string;
    predecessorClipId?:string;
    predecessorInPlan?:boolean;
    status:"independent"|"invalid-boundary"|"dependent";
    mode?:"tail-frame"|"motion-context"|"video-continuation";
    selectionEvidence?:SelectionEvidence;
    predecessorTakeId?:string;
    /** Offline plans cannot verify live fixed workflow/engine receipts. Backend
     * preview can separately prove exact native tail transport. */
    executionBlocked:boolean;
    reason?:string;
};

function predecessorEvidence(project:FolderProject,episodeId:string,clipId:string,resolved:readonly FolderClipReferences[]):{selectionEvidence:SelectionEvidence;predecessorTakeId?:string}{
    const ep=project.episodes[episodeId],selection=ep.selections[clipId];
    if(!selection)return {selectionEvidence:"missing-selection"};
    try{
        const history=readFolderHistory(project,episodeId,clipId);
        const take=selection.takeId?history.takes.find(t=>t.id===selection.takeId):undefined;
        const attempt=take?.attemptId?history.attempts.find(a=>a.id===take.attemptId):undefined;
        if(!take||take.source!=="execution"||!attempt)return {selectionEvidence:"missing-execution-receipt"};
        if(selection.file!==take.file||project.inputHashes[selection.file]!==take.sha256||
            selection.sha256!==undefined&&selection.sha256!==take.sha256||
            JSON.stringify(take.actualReferences?.map(r=>r.sha256))!==JSON.stringify([...attempt.input.clip.references.map(r=>r.sha256),...(attempt.input.tailFrame?[attempt.input.tailFrame.artifactSha256]:[])]))
            return {selectionEvidence:"selection-evidence-mismatch"};
        if(folderExecutionHash(attempt.input.clip)!==folderExecutionHash(folderClipInput(project,episodeId,clipId,resolved.filter(r=>r.episodeId===episodeId&&r.clipId===clipId)))||!folderTailBasisMatches(project,attempt.input,resolved))
            return {selectionEvidence:"source-input-changed"};
        return {selectionEvidence:"portable-receipt-current",predecessorTakeId:take.id};
    }catch{return {selectionEvidence:"selection-evidence-mismatch"};}
}

export function folderBatchDependencies(project:FolderProject,episodeId:string,clipIds:readonly string[],resolved:readonly FolderClipReferences[]=resolveFolderReferences(project)):FolderDependencyRow[]{
    const ep=project.episodes[episodeId],report=folderContinuity(project,episodeId),scope=new Set(clipIds);
    const rows=new Map(report.rows.map(r=>[r.to,r]));
    const adjacencies=new Set(report.rows.map(r=>JSON.stringify([r.from,r.to])));
    const invalidTargets=new Set(ep.boundaries?.filter(b=>!adjacencies.has(JSON.stringify([b.from,b.to]))).map(b=>b.to));
    const orphanTargets=new Set(report.orphaned.map(d=>d.targetId));
    return clipIds.map(clipId=>{
        const incoming=rows.get(clipId);
        const invalid=invalidTargets.has(clipId)||orphanTargets.has(clipId)||incoming?.status==="conflict";
        if(invalid)return {clipId,status:"invalid-boundary",executionBlocked:true,reason:"FOLDER_CONTINUITY_REVIEW_REQUIRED: Conflicting or non-adjacent continuity edge"};
        if(incoming?.status!=="continuation"||!incoming.decision)return {clipId,status:"independent",executionBlocked:false};
        const mode=incoming.decision.tailFrame?"tail-frame":incoming.decision.videoContinuation?"video-continuation":"motion-context";
        const evidence=predecessorEvidence(project,episodeId,incoming.from,resolved);
        return {clipId,predecessorClipId:incoming.from,predecessorInPlan:scope.has(incoming.from),status:"dependent",mode,
            ...evidence,executionBlocked:true,
            reason:"FOLDER_CONTINUITY_REVIEW_REQUIRED: "+incoming.from+" → "+clipId+
                "; "+evidence.selectionEvidence+"; verify live original receipt and fixed workflow in Backend preview"};
    });
}

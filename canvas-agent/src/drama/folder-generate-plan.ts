import { readFolderProject, type FolderProject } from "./folder-project.js";
import { folderBatchDependencies, folderBatchChunks, folderBatchRequestLimit, type FolderDependencyRow } from "./folder-batch-dependencies.js";
import { folderClipInput, folderExecutionHash, readFolderHistory, folderTailBasisMatches } from "./folder-execution.js";
import { resolveFolderReferences } from "./folder-references.js";

export type FolderPlanCategory =
    | "reusable"
    | "submit"
    | "waiting-tailframe"
    | "missing-reference"
    | "blocked";

export type FolderPlanRow = {
    episodeId:string; clipId:string; category:FolderPlanCategory;
    inputHash?:string; selectedTakeId?:string; reason?:string; dependency?:FolderDependencyRow;
};

/** Deterministic, offline generation plan. It classifies every Clip into one
 * mutually exclusive bucket from formal sources, history and continuity, and
 * never submits a task or touches Backend/model configuration. */
export function folderGeneratePlan(project:FolderProject,episodeId:string,clipIds?:string[]) {
    const ep=project.episodes[episodeId];
    if(!ep)throw new Error("Unknown folder episode: "+episodeId);
    const all=clipIds??Object.keys(ep.prompts);
    if(new Set(all).size!==all.length)throw new Error("Duplicate Clip ID in generation plan");
    for(const clipId of all)if(!Object.hasOwn(ep.prompts,clipId))throw new Error("Unknown Clip: "+episodeId+"/"+clipId);
    // Resolve exactly once from this immutable authoring snapshot; direct
    // passage of each row also avoids repeatedly searching the full array.
    // Keep the prior per-row compiler error behavior on an invalid snapshot.
    let resolved:ReturnType<typeof resolveFolderReferences>;
    let resolutionError:unknown;
    let resolutionFailed=false;
    try{resolved=resolveFolderReferences(project);}
    catch(error){resolutionFailed=true;resolutionError=error;resolved=[];}
    const clipReferences=new Map(resolved.filter(r=>r.episodeId===episodeId).map(r=>[r.clipId,[r]]));
    const dependencies=folderBatchDependencies(project,episodeId,all,resolved);
    const dependencyByClip=new Map(dependencies.map(row=>[row.clipId,row]));
    const rows:FolderPlanRow[]=[];
    for(const clipId of all){
        const dependency=dependencyByClip.get(clipId)!;
        let inputHash:string|undefined;
        try{
            if(resolutionFailed)throw resolutionError;
            inputHash=folderExecutionHash(folderClipInput(project,episodeId,clipId,clipReferences.get(clipId)??[]));
        }catch(error){
            rows.push({episodeId,clipId,category:"missing-reference",dependency,reason:error instanceof Error?error.message:String(error)});
            continue;
        }
        const history=readFolderHistory(project,episodeId,clipId);
        const selection=ep.selections[clipId];
        const selected=history.takes.find(take=>Boolean(selection&&((selection.takeId===take.id&&selection.file===take.file)||(!selection.takeId&&project.inputHashes[selection.file]===take.sha256&&take.source==="local"))&&project.inputHashes[take.file]===take.sha256));
        const unchanged=selected?history.attempts.some(a=>a.id===selected.attemptId&&folderExecutionHash(a.input.clip)===inputHash&&folderTailBasisMatches(project,a.input,resolved))||
            (!selected.attemptId&&dependency.status==="independent"&&selected.legacy?.inputOutdated===false):false;
        const reusable=Boolean(selected&&unchanged);
        if(dependency.executionBlocked&&(!reusable||dependency.mode!=="tail-frame"||dependency.status!=="dependent")){
            rows.push({episodeId,clipId,category:dependency.mode==="tail-frame"?"waiting-tailframe":"blocked",inputHash,dependency,reason:dependency.reason});
            continue;
        }
        rows.push({episodeId,clipId,dependency,category:reusable?"reusable":"submit",inputHash,
            ...(selected?{selectedTakeId:selected.id}:{}),
            ...(reusable?{}:{reason:selected?"当前选片输入已变化":"尚无当前选片"})});
    }
    const counts={total:rows.length,reusable:0,submit:0,waitingTailframe:0,missingReference:0,blocked:0};
    for(const row of rows){
        if(row.category==="reusable")counts.reusable++;
        else if(row.category==="submit")counts.submit++;
        else if(row.category==="waiting-tailframe")counts.waitingTailframe++;
        else if(row.category==="missing-reference")counts.missingReference++;
        else counts.blocked++;
    }
    const submitClipIds=rows.filter(row=>row.category==="submit").map(row=>row.clipId);
    return {projectId:project.project.id,episodeId,counts,rows,dependencies,
        batchRequestLimit:folderBatchRequestLimit,previewGroups:folderBatchChunks(submitClipIds),
        submitClipIds,
        reusableClipIds:rows.filter(row=>row.category==="reusable").map(row=>row.clipId),
        mediaSubmitted:false as const};
}

export function runFolderGeneratePlan(root:string,episodeId:string,clipIds?:string[]) {
    return folderGeneratePlan(readFolderProject(root,{includeSourceFiles:true}),episodeId,clipIds);
}

import { readFolderProject, type FolderProject } from "./folder-project.js";
import { folderContinuity } from "./folder-continuity.js";
import { folderClipInput, folderExecutionHash, readFolderHistory } from "./folder-execution.js";

export type FolderPlanCategory =
    | "reusable"
    | "submit"
    | "waiting-tailframe"
    | "missing-reference"
    | "blocked";

export type FolderPlanRow = {
    episodeId:string; clipId:string; category:FolderPlanCategory;
    inputHash?:string; selectedTakeId?:string; reason?:string;
};

/** Deterministic, offline generation plan. It classifies every Clip into one
 * mutually exclusive bucket from formal sources, history and continuity, and
 * never submits a task or touches Backend/model configuration. */
export function folderGeneratePlan(project:FolderProject,episodeId:string,clipIds?:string[]) {
    const ep=project.episodes[episodeId];
    if(!ep)throw new Error("Unknown folder episode: "+episodeId);
    const all=clipIds??Object.keys(ep.prompts);
    if(new Set(all).size!==all.length)throw new Error("Duplicate Clip ID in generation plan");
    const continuity=folderContinuity(project,episodeId);
    const rows:FolderPlanRow[]=[];
    for(const clipId of all){
        if(!Object.hasOwn(ep.prompts,clipId))throw new Error("Unknown Clip: "+episodeId+"/"+clipId);
        let inputHash:string|undefined;
        try{
            inputHash=folderExecutionHash(folderClipInput(project,episodeId,clipId));
        }catch(error){
            rows.push({episodeId,clipId,category:"missing-reference",reason:error instanceof Error?error.message:String(error)});
            continue;
        }
        const incoming=continuity.rows.find(row=>row.to===clipId);
        const invalidIncoming=ep.boundaries?.some(b=>b.to===clipId&&!continuity.rows.some(r=>r.from===b.from&&r.to===b.to));
        const waitingTail=incoming?.status==="continuation"&&incoming.decision?.tailFrame===true;
        const blocked=incoming?.executionBlocked||invalidIncoming||continuity.orphaned.some(d=>d.targetId===clipId);
        if(waitingTail||blocked){
            rows.push({episodeId,clipId,category:waitingTail?"waiting-tailframe":"blocked",inputHash,
                reason:waitingTail?"等待前段尾帧："+(incoming?.from??""):"FOLDER_CONTINUITY_REVIEW_REQUIRED: "+(incoming?incoming.from+" → "+incoming.to:clipId)});
            continue;
        }
        const history=readFolderHistory(project,episodeId,clipId);
        const selection=ep.selections[clipId];
        const selected=history.takes.find(take=>Boolean(selection&&(selection.takeId===take.id||(!selection.takeId&&project.inputHashes[selection.file]===take.sha256&&take.source==="local"))&&project.inputHashes[take.file]===take.sha256));
        const unchanged=selected?history.attempts.some(a=>a.id===selected.attemptId&&folderExecutionHash(a.input.clip)===inputHash)||
            (!selected.attemptId&&selected.legacy?.inputOutdated===false):false;
        const reusable=Boolean(selected&&unchanged);
        rows.push({episodeId,clipId,category:reusable?"reusable":"submit",inputHash,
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
    return {projectId:project.project.id,episodeId,counts,rows,
        submitClipIds:rows.filter(row=>row.category==="submit").map(row=>row.clipId),
        reusableClipIds:rows.filter(row=>row.category==="reusable").map(row=>row.clipId),
        mediaSubmitted:false as const};
}

export function runFolderGeneratePlan(root:string,episodeId:string,clipIds?:string[]) {
    return folderGeneratePlan(readFolderProject(root,{includeSourceFiles:true}),episodeId,clipIds);
}

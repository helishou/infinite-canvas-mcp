import type {FolderQueueSnapshot,FolderQueueTask} from "@/services/folder-project-api";
export type FolderQueueRow={episodeId:string;clipId:string;attemptId:string;state:string;reason?:string;model?:string;taskId?:string;progress?:number;planId?:string;updatedAt?:string;createdAt?:string};
export const queueActive=(state:string)=>["queued","pending","waiting-tailframe","submitting","running","capturing"].includes(state);
export const queueException=(state:string)=>["failed","blocked","reconciling","registered","selection-skipped"].includes(state);
export function folderQueueRows(snapshot:FolderQueueSnapshot):FolderQueueRow[]{
    const tasks=new Map<string,FolderQueueTask>(snapshot.tasks.map(row=>[row.attemptId,row]));
    const combined:FolderQueueRow[]=[];
    for(const run of snapshot.runs)for(const row of run.rows){
        const task=tasks.get(row.attemptId);
        const matching=task?.episodeId===row.episodeId&&task.clipId===row.clipId&&(!row.taskId||row.taskId===task.taskId);
        if(matching)tasks.delete(row.attemptId);
        // The scheduler owns plan closure and dependency outcome, but an
        // observed admitted task may progress between scheduler ticks.
        const state=matching&&queueActive(row.state)&&task.state!=="completed"&&task.state!=="selection-skipped"?task.state:row.state;
        combined.push({episodeId:row.episodeId,clipId:row.clipId,attemptId:row.attemptId,planId:run.planId,state,model:row.model,taskId:row.taskId??(matching?task.taskId:undefined),reason:matching&&queueActive(row.state)?task.reason??row.reason:row.reason??(matching&&task.state==="failed"?task.reason:undefined),progress:matching?task.progress:undefined,updatedAt:matching?task.updatedAt:undefined,createdAt:matching?task.createdAt??run.createdAt:run.createdAt});
    }
    combined.push(...tasks.values());
    // Never collapse two distinct attempts on the same Clip or count a
    // scheduled job again as a standalone admission.
    return combined.map(row=>["completed","skipped","cancelled"].includes(row.state)?{...row,reason:undefined}:row);
}
export function folderQueueCounts(rows:readonly FolderQueueRow[]){
    return {running:rows.filter(r=>["submitting","running","capturing"].includes(r.state)).length,
        waiting:rows.filter(r=>["queued","pending","waiting-tailframe"].includes(r.state)).length,
        done:rows.filter(r=>["completed","skipped"].includes(r.state)).length,
        exceptions:rows.filter(r=>queueException(r.state)).length};
}

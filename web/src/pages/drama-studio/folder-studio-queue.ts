import type {FolderSnapshot,FolderQueueSnapshot} from "@/services/folder-project-api";
import {folderQueueRows,queueException,queueActive,type FolderQueueRow} from "../folder-project/queue-model";
import type {StudioInboxItem} from "./studio-inbox-failures";
import type {EpisodeSchedulerStatus} from "./studio-episode-scheduler";

/** The full queue is history. The Inbox is only current actionable items.
 * Unknown original receipts remain visible until that exact receipt is resolved.
 * A newer, dated attempt can supersede a definite terminal failure, never
 * an unresolved receipt. Old servers without clocks cannot prove supersession. */
export function folderCurrentQueue(snapshot:FolderSnapshot,queue:FolderQueueSnapshot) {
    const locations=new Map(snapshot.project.episodes.flatMap((episodeId,index)=>{
        const episode=snapshot.episodes[episodeId];
        return episode?episode.scenes.flatMap(sceneId=>episode.sceneRecords[sceneId].clips)
            .map((clip,i)=>[JSON.stringify([episodeId,clip.id]),{no:index+1,segmentNo:i+1,selectedTake:episode.selections[clip.id]?.takeId}] as const):[];
    }));
    const rows=folderQueueRows(queue).filter(row=>locations.has(JSON.stringify([row.episodeId,row.clipId])));
    const newest=new Map<string,number>();
    const location=(row:FolderQueueRow)=>JSON.stringify([row.episodeId,row.clipId]);
    for(const row of rows) {
        // A cancelled/preflight-blocked later plan does not resolve an old failure.
        if(["cancelled","blocked","pending","waiting-tailframe"].includes(row.state)) continue;
        const when=Date.parse(row.createdAt??"");
        if(Number.isFinite(when))newest.set(location(row),Math.max(when,newest.get(location(row))??-Infinity));
    }
    const current=rows.filter(row=>{
        if(row.state==="reconciling"||row.state==="registered"||queueActive(row.state))return true;
        if(!queueException(row.state))return false;
        if(row.state==="selection-skipped"&&locations.get(location(row))?.selectedTake===row.attemptId)return false;
        const when=Date.parse(row.createdAt??"");
        return !Number.isFinite(when)||when>=(newest.get(location(row))??-Infinity);
    });
    return {rows:current,locations};
}

export function folderInboxItems(snapshot:FolderSnapshot,queue:FolderQueueSnapshot):StudioInboxItem[] {
    const {rows,locations}=folderCurrentQueue(snapshot,queue);
    const labels:Record<string,string>={failed:"视频生成失败",blocked:"生产需处理",registered:"原任务待恢复",reconciling:"原任务待核对","selection-skipped":"已归档 · 待查看选片"};
    return rows.filter(row=>queueException(row.state)).map(row=>{
        const loc=locations.get(JSON.stringify([row.episodeId,row.clipId]))!;
        const label=labels[row.state]??"需处理";
        return {id:"folder:"+row.attemptId,kind:"segment_failed",severity:row.state==="failed"?"error":"warning",
            title:`第${loc.no}集 · 第${loc.segmentNo}段 · ${label}`,detail:row.reason??label,
            episodeId:row.episodeId,episodeNo:loc.no,segmentId:row.clipId,currentSegmentId:row.clipId,segmentStep:"video",
            runtimeTaskId:row.taskId,folderState:row.state,
            retryBlocked:row.state==="reconciling"||row.state==="registered"?"先核对或恢复原任务，不要重复提交。":"打开本段检查真实状态、已有选片，再决定后续操作。"};
    });
}

export function folderEpisodeQueueStatuses(snapshot:FolderSnapshot,queue:FolderQueueSnapshot):Map<string,EpisodeSchedulerStatus> {
    const {rows}=folderCurrentQueue(snapshot,queue),byEpisode=new Map<string,FolderQueueRow[]>();
    for(const row of rows){const group=byEpisode.get(row.episodeId)??[];group.push(row);byEpisode.set(row.episodeId,group);}
    const statuses=new Map<string,EpisodeSchedulerStatus>();
    for(const [id,group] of byEpisode){
        const running=group.filter(r=>["running","submitting","capturing"].includes(r.state)).length;
        const failures=group.filter(r=>r.state==="failed").length;
        const review=group.filter(r=>queueException(r.state)).length;
        const waiting=group.filter(r=>queueActive(r.state)).length;
        const detail=group.find(r=>queueException(r.state))?.reason;
        if(running)statuses.set(id,{text:`${running} 项制作中`,tone:"working",action:"queue"});
        else if(failures)statuses.set(id,{text:`${failures} 项需要处理`,tone:"failed",action:"queue",detail});
        else if(review)statuses.set(id,{text:`${review} 项需要核对`,tone:"review",action:"queue",detail});
        else if(waiting)statuses.set(id,{text:`${waiting} 项排队等待`,tone:"pending",action:"queue"});
    }
    return statuses;
}

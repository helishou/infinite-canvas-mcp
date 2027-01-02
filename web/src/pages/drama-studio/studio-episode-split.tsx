import { useEffect, useState, useRef } from "react";
import { Alert, App, Input, Modal } from "antd";
import { nanoid } from "nanoid";
import { fetchProductionClipNumbers, previewEpisodeSplit, applyEpisodeSplit, type EpisodeSplitPlan, type EpisodeSplitInput } from "@/services/backend-api";

/** The backend freezes and validates the actual split, including the destination
 * identities and current media. UI numbers are only a display projection. */
import { previewFolderEpisodeSplit, applyFolderEpisodeSplit } from "@/services/folder-project-api";
import { useStudioProjectSource } from "./studio-project-source";
import { splitTargets } from "./studio-episode-split-targets";

export function StudioEpisodeSplit({episode,onClose,onChanged}:{episode:{id:string;no:number;title:string};onClose:()=>void;onChanged:()=>Promise<unknown>}) {
    const {message}=App.useApp();
    const source=useStudioProjectSource();
    const folder=source.kind==="folder"?source.folder:null;
    const sessionId=folder?.snapshot?.sessionId;
    const [cuts,setCuts]=useState(""); const [titles,setTitles]=useState("");
    const [numbers,setNumbers]=useState<Record<string,number>|null>(null);
    const [review,setReview]=useState<{input:EpisodeSplitInput;plan:EpisodeSplitPlan;operationId:string;sessionId?:string}|null>(null);
    const [error,setError]=useState("");const [busy,setBusy]=useState(false);
    const inFlight=useRef(false);const mounted=useRef(false);
    useEffect(()=>{
        mounted.current=true;
        let current=true;
        if(folder){
            const ep=folder.snapshot?.episodes[episode.id];
            if(ep)setNumbers(Object.fromEntries(ep.scenes.flatMap(scene=>ep.sceneRecords[scene].clips).map((clip,i)=>[clip.id,i+1])));
            else setError("未知文件工程分集");
        }else fetchProductionClipNumbers(episode.id).then(value=>{if(current)setNumbers(value);}).catch(e=>{if(current)setError(String(e.message||e));});
        return()=>{current=false;mounted.current=false;};
    },[episode.id,sessionId]);
    const change=(setter:(value:string)=>void,value:string)=>{setter(value);setReview(null);setError("");};
    const act=async()=>{
        if(inFlight.current||!numbers)return;
        inFlight.current=true;setBusy(true);setError("");
        try {
            if(review){
                if(review.plan.blockedIssues.length)throw new Error("请先解决预览中的阻塞");
                if(folder){
                    if(!sessionId||sessionId!==review.sessionId||folder.conflict||folder.error)throw Error("文件工程已切换或需重新核对");
                    const next=await applyFolderEpisodeSplit(sessionId,{episodeId:episode.id,...review.input,expectedPlanHash:review.plan.planHash});
                    folder.acceptSnapshot(next);
                }else{
                    if(review.sessionId)throw Error("制作台来源已切换，请重新预览");
                    await applyEpisodeSplit(episode.id,{...review.input,expectedPlanHash:review.plan.planHash,operationId:review.operationId});
                }
                message.success("分集已拆分，原有媒体与历史版本保留");
                await onChanged().catch(()=>undefined);if(mounted.current)onClose();
            }else{
                const afterTargetIds=splitTargets(numbers,cuts);
                const custom=titles.trim()?titles.split("|").map(t=>t.trim()):undefined;
                if(custom&&(custom.some(t=>!t)||custom.length!==afterTargetIds.length+1))throw new Error("标题数量应与拆分后的分集数量一致，用 | 分隔");
                const input={afterTargetIds,...(custom?{titles:custom}:{})};
                const plan=folder?await previewFolderEpisodeSplit(sessionId!,{episodeId:episode.id,...input}):await previewEpisodeSplit(episode.id,input);
                if(plan.sourceEpisodeId!==episode.id||!plan.planHash||!Array.isArray(plan.groups)||!Array.isArray(plan.blockedIssues))throw new Error("拆集预览无效，请刷新后重试");
                // Keep this exact operation ID across ambiguous transport errors.
                if(mounted.current)setReview({input,plan,operationId:nanoid(),sessionId});
            }
        }catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
        finally{inFlight.current=false;if(mounted.current)setBusy(false);}
    };
    const count=numbers?Object.keys(numbers).length:null;
    return <Modal title={`拆分第 ${episode.no} 集 · ${episode.title}`} open onCancel={()=>{if(!inFlight.current)onClose();}} onOk={()=>void act()} confirmLoading={busy} okText={review?"确认拆分":"预览拆分"} cancelText="取消" width={640} okButtonProps={{disabled:!numbers||!cuts.trim()||Boolean(review?.plan.blockedIssues.length)}}>
        <div className="space-y-3">
            <p>按正式剧情段切分，同一剧目的已有视频、引用、生成日志及历史版本将保留。不会重新生成视频。</p>
            {folder&&<p className="text-muted-foreground">文件工程须按完整场次切分，原文须有唯一可核对的锚点；绑定章节只能按完整章节拆分。已有选片和历史媒体保留，跨集旧任务只作为历史来源，不能冒充当前输入验证。</p>}
            <div>当前正式剧情段：{count===null?"读取中…":count}</div>
            <label className="block">在哪些剧情段之后拆分<Input aria-label="拆分切点" disabled={busy} value={cuts} placeholder="例如 12,26" onChange={e=>change(setCuts,e.target.value)} /></label>
            <label className="block">分集标题（可选，用 | 分隔）<Input aria-label="拆分后标题" disabled={busy} value={titles} placeholder="保留当前标题或输入每集标题" onChange={e=>change(setTitles,e.target.value)} /></label>
            {review&&<div data-studio-episode-split-review className="space-y-2">
                {review.plan.groups.map(group=><div key={group.episodeId} className="rounded border border-border p-2"><strong>第 {group.episodeNumber} 集 · {group.title}</strong><div>{group.targetIds.length} 段 · 已有视频 {group.selectedVideos}/{group.targetIds.length}</div></div>)}
                <p>预计新增视频生成：{review.plan.predictedNewVideoGenerations}</p><p>已有后续分集按顺序编号，稳定 ID 不变。</p>
                {review.plan.blockedIssues.length>0&&<Alert type="warning" showIcon message="暂不能拆分" description={review.plan.blockedIssues.join("；")} />}
                <button type="button" className="text-primary" disabled={busy} onClick={()=>setReview(null)}>重新预览</button>
            </div>}
            {error&&<Alert type="error" showIcon message={error}/>}
        </div>
    </Modal>;
}

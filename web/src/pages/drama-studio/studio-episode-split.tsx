import { useEffect, useState, useRef } from "react";
import { Alert, App, Input, Modal } from "antd";
import { nanoid } from "nanoid";
import { fetchProductionClipNumbers, previewEpisodeSplit, applyEpisodeSplit, type EpisodeSplitPlan, type EpisodeSplitInput } from "@/services/backend-api";

/** The backend freezes and validates the actual split, including the destination
 * identities and current media. UI numbers are only a display projection. */
import { previewFolderEpisodeSplit, applyFolderEpisodeSplit, type FolderSplitBoundary } from "@/services/folder-project-api";
import { useStudioProjectSource } from "./studio-project-source";
import { splitTargets } from "./studio-episode-split-targets";

export function StudioEpisodeSplit({episode,onClose,onChanged}:{episode:{id:string;no:number;title:string};onClose:()=>void;onChanged:()=>Promise<unknown>}) {
    const {message}=App.useApp();
    const source=useStudioProjectSource();
    const folder=source.kind==="folder"?source.folder:null;
    const sessionId=folder?.snapshot?.sessionId;
    const [cuts,setCuts]=useState(""); const [titles,setTitles]=useState("");
    const [databaseNumbers,setNumbers]=useState<Record<string,number>|null>(null);
    const ep=folder?.snapshot?.episodes[episode.id];
    const folderRows=ep?.scenes.flatMap((sceneId,sceneIndex)=>{
        const scene=ep.sceneRecords[sceneId];
        return scene.clips.map(clip=>{
            const shot=scene.shots.find(row=>row.id===clip.shotIds[0]);
            const label=[shot?.title,shot?.sourceQuote,shot?.visual].find(value=>typeof value==="string"&&value.trim());
            return {id:clip.id,scene:sceneIndex+1,label:typeof label==="string"?label.trim().slice(0,80):""};
        });
    });
    const order=folderRows?.map(row=>row.id);
    const orderKey=order&&sessionId?JSON.stringify([sessionId,order]):null;
    const numbers=folder?(folderRows?Object.fromEntries(folderRows.map((row,i)=>[row.id,i+1])):null):databaseNumbers;
    const [reviewedOrder,setReviewedOrder]=useState<string|null>(null);
    const latestOrder=useRef(orderKey);latestOrder.current=orderKey;
    const orderChanged=Boolean(folder&&cuts.trim()&&reviewedOrder!==orderKey);
    const [review,setReview]=useState<{input:EpisodeSplitInput;plan:EpisodeSplitPlan;operationId:string;sessionId?:string;orderKey?:string|null;labels?:string[]}|null>(null);
    const [error,setError]=useState("");const [busy,setBusy]=useState(false);
    const inFlight=useRef(false);const mounted=useRef(false);
    useEffect(()=>{
        mounted.current=true;
        return()=>{mounted.current=false;};
    },[]);
    useEffect(()=>{
        let current=true;
        if(!folder)fetchProductionClipNumbers(episode.id).then(value=>{if(current)setNumbers(value);}).catch(e=>{if(current)setError(String(e.message||e));});
        return()=>{current=false;};
    },[episode.id,source.kind]);
    useEffect(()=>{
        if(folder&&review?.orderKey!==orderKey&&review)setReview(null);
    },[orderKey,review,source.kind]);
    const boundaryLabel=({from,to}:FolderSplitBoundary)=>{
        const describe=(row:typeof from)=>`第 ${row.no} 段（场${row.scene}${row.label?" · "+row.label:""}）`;
        return `切在 ${describe(from)} 与 ${describe(to)} 之间`;
    };
    const currentLabels=()=>{
        if(!folderRows||!numbers||!cuts.trim())return [];
        try{
            return splitTargets(numbers,cuts).map(id=>{
                const n=numbers[id],from=folderRows[n-1],to=folderRows[n];
                return boundaryLabel({from:{...from,no:n},to:{...to,no:n+1}});
            });
        }catch{return [];}
    };
    const change=(setter:(value:string)=>void,value:string)=>{setter(value);setReview(null);setError("");if(setter===setCuts){setReviewedOrder(orderKey);}};
    const act=async()=>{
        if(inFlight.current||!numbers||orderChanged)return;
        inFlight.current=true;setBusy(true);setError("");
        try {
            if(review){
                if(review.plan.blockedIssues.length)throw new Error("请先解决预览中的阻塞");
                if(folder){
                    if(!sessionId||sessionId!==review.sessionId||review.orderKey!==orderKey||folder.loading||folder.conflict||folder.error)throw Error("文件工程已切换或需重新核对");
                    const next=await applyFolderEpisodeSplit(sessionId,{episodeId:episode.id,...review.input,expectedTargetOrder:order,expectedPlanHash:review.plan.planHash});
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
                if(folder&&(!sessionId||!order||folder.loading||folder.conflict||folder.error))throw Error("文件工程已切换或需重新核对");
                const plan=folder?await previewFolderEpisodeSplit(sessionId!,{episodeId:episode.id,...input,expectedTargetOrder:order}):await previewEpisodeSplit(episode.id,input);
                if(plan.sourceEpisodeId!==episode.id||!plan.planHash||!Array.isArray(plan.groups)||!Array.isArray(plan.blockedIssues))throw new Error("拆集预览无效，请刷新后重试");
                if(folder&&(latestOrder.current!==orderKey||JSON.stringify(plan.groups.flatMap(group=>group.targetIds))!==JSON.stringify(order)))throw Error("正式剧情段顺序已变化，请重新核对切点");
                const boundaries=(plan as EpisodeSplitPlan&{boundaries?:FolderSplitBoundary[]}).boundaries;
                if(folder&&(!boundaries||boundaries.length!==afterTargetIds.length||boundaries.some((b,i)=>b.from.id!==afterTargetIds[i]||b.to.id!==order![b.from.no]||b.from.no!==numbers[b.from.id]||b.to.no!==b.from.no+1)))throw Error("拆集切点证据不一致，请重新预览");
                // Keep this exact operation ID across ambiguous transport errors.
                if(mounted.current)setReview({input,plan,operationId:nanoid(),sessionId,orderKey,labels:boundaries?.map(boundaryLabel)});
            }
        }catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
        finally{inFlight.current=false;if(mounted.current)setBusy(false);}
    };
    const count=numbers?Object.keys(numbers).length:null;
    const activeReview=folder&&review?.orderKey!==orderKey?null:review;
    const labels=currentLabels();
    return <Modal title={`拆分第 ${episode.no} 集 · ${episode.title}`} open onCancel={()=>{if(!inFlight.current)onClose();}} onOk={()=>void act()} confirmLoading={busy} okText={activeReview?"确认拆分":"预览拆分"} cancelText="取消" width={640} okButtonProps={{"aria-label":activeReview?"确认拆分":"预览拆分",disabled:!numbers||!cuts.trim()||orderChanged||Boolean(activeReview?.plan.blockedIssues.length)}}>
        <div className="space-y-3">
            <p>按正式剧情段切分，同一剧目的已有视频、引用、生成日志及历史版本将保留。不会重新生成视频。</p>
            {folder&&<p className="text-muted-foreground">文件工程须按完整场次切分，原文须有唯一可核对的锚点；绑定章节只能按完整章节拆分。已有选片和历史媒体保留，跨集旧任务只作为历史来源，不能冒充当前输入验证。</p>}
            <div>当前正式剧情段：{count===null?"读取中…":count}</div>
            <label className="block">在哪些剧情段之后拆分<Input aria-label="拆分切点" disabled={busy} value={cuts} placeholder="例如 12,26" onChange={e=>change(setCuts,e.target.value)} /></label>
            <label className="block">分集标题（可选，用 | 分隔）<Input aria-label="拆分后标题" disabled={busy} value={titles} placeholder="保留当前标题或输入每集标题" onChange={e=>change(setTitles,e.target.value)} /></label>
            {orderChanged&&<Alert type="warning" showIcon message="正式剧情段顺序已变化，请核对当前切点" action={<button type="button" className="text-primary" disabled={busy||!labels.length} onClick={()=>{setReviewedOrder(orderKey);setReview(null);setError("");}}>使用当前段顺序</button>}/>}
            {!activeReview&&labels.length>0&&<div data-studio-episode-split-boundaries className="space-y-1 text-sm">{labels.map(label=><div key={label}>{label}</div>)}</div>}
            {activeReview&&<div data-studio-episode-split-review className="space-y-2">
                {activeReview.labels?.map(label=><div key={label} data-studio-episode-split-boundary>{label}</div>)}
                {activeReview.plan.groups.map(group=><div key={group.episodeId} className="rounded border border-border p-2"><strong>第 {group.episodeNumber} 集 · {group.title}</strong><div>{group.targetIds.length} 段 · 已有视频 {group.selectedVideos}/{group.targetIds.length}</div></div>)}
                <p>预计新增视频生成：{activeReview.plan.predictedNewVideoGenerations}</p><p>已有后续分集按顺序编号，稳定 ID 不变。</p>
                {activeReview.plan.blockedIssues.length>0&&<Alert type="warning" showIcon message="暂不能拆分" description={activeReview.plan.blockedIssues.join("；")} />}
                <button type="button" className="text-primary" disabled={busy} onClick={()=>setReview(null)}>重新预览</button>
            </div>}
            {error&&<Alert type="error" showIcon message={error}/>}
        </div>
    </Modal>;
}

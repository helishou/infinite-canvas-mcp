import {useEffect,useMemo,useRef,useState} from "react";
import {Alert,Button,Input,Modal,Progress,Select,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {folderModels,folderProductionPreview,folderProductionStart,folderProductionControl,type FolderSnapshot,type FolderReviewedProductionPlan,type FolderQueueSnapshot} from "@/services/folder-project-api";

import {folderCurrentQueue} from "../drama-studio/folder-studio-queue";
import {folderQueueRows,folderQueueCounts,queueActive,queueException,type FolderQueueRow} from "./queue-model";

export function FolderProductionPanel({snapshot,blocked,onInspect,queue,queueError,refresh,requestOpen}:{snapshot:FolderSnapshot;blocked:boolean;onInspect:(row:FolderQueueRow)=>void;queue:FolderQueueSnapshot|null;queueError:string;refresh:()=>Promise<unknown>;requestOpen:{id:number;episodes:string[]}|null}){
    const {t}=useTranslation(),label=(key:string)=>t("folderProject."+key);
    const [open,setOpen]=useState(false),[models,setModels]=useState<{id:string;name:string}[]>([]),[model,setModel]=useState(""),[size,setSize]=useState(""),[episodes,setEpisodes]=useState<string[]>([]),[plan,setPlan]=useState<FolderReviewedProductionPlan|null>(null),[queueOpen,setQueueOpen]=useState(false),[filter,setFilter]=useState<"all"|"active"|"failed">("all"),[chosen,setChosen]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const live=useRef(true),locked=useRef(false);
    useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
    const act=async(work:()=>Promise<void>)=>{if(locked.current)return;locked.current=true;setBusy(true);setError("");try{await work();}catch(e){if(live.current)setError(e instanceof Error?e.message:String(e));}finally{locked.current=false;if(live.current)setBusy(false);}};
    const runs=queue?.runs??[];
    const allRows=useMemo(()=>queue?folderQueueRows(queue):[],[queue]);
    const currentRows=useMemo(()=>queue?folderCurrentQueue(snapshot,queue).rows:[],[snapshot,queue]);
    const counts={...folderQueueCounts(allRows),exceptions:currentRows.filter(r=>queueException(r.state)).length};
    const rows=filter==="all"?allRows:filter==="active"?allRows.filter(r=>queueActive(r.state)):currentRows.filter(r=>queueException(r.state));
    const [inspected,setInspected]=useState<FolderQueueRow|null>(null);
    const detail=inspected&&(allRows.find(r=>r.attemptId===inspected.attemptId&&r.episodeId===inspected.episodeId&&r.clipId===inspected.clipId&&r.planId===inspected.planId)??inspected);
    const ordinal=useMemo(()=>new Map(snapshot.project.episodes.flatMap(id=>snapshot.episodes[id].scenes.flatMap(scene=>snapshot.episodes[id].sceneRecords[scene].clips).map((clip,i)=>[JSON.stringify([id,clip.id]),i+1] as const))),[snapshot]);
    const rowLabel=(row:FolderQueueRow)=>`${snapshot.episodes[row.episodeId]?.title??row.episodeId} · ${ordinal.get(JSON.stringify([row.episodeId,row.clipId]))??row.clipId}`;
    const stateLabel=(state:string)=>label(state==="registered"||state==="queued"?"status_"+state:state==="selection-skipped"?"capture_selection-skipped":"production_row_"+state);
    const active=runs.find(r=>r.state==="running"||r.state==="paused"),current=runs.find(r=>r.planId===chosen)??active??runs[0];
    const show=(preselected:string[]=[])=>{setOpen(true);setPlan(null);setEpisodes(preselected.filter(id=>snapshot.episodes[id]&&!snapshot.episodes[id].archivedAt));void act(async()=>{const result=await folderModels(snapshot.sessionId);if(live.current)setModels(result.models);await refresh();});};
    const shown=useRef(0);
    useEffect(()=>{if(requestOpen&&requestOpen.id!==shown.current){shown.current=requestOpen.id;show(requestOpen.episodes);}},[requestOpen]);
    const preview=()=>void act(async()=>{if(blocked)return;const targets=episodes.flatMap(episodeId=>snapshot.episodes[episodeId].scenes.flatMap(sceneId=>snapshot.episodes[episodeId].sceneRecords[sceneId].clips.map(clip=>({episodeId,clipId:clip.id}))));const result=await folderProductionPreview(snapshot.sessionId,{targets,...(model?{model}:{}),...(size.trim()?{size:size.trim()}:{}),skipCurrentSelected:true});if(live.current)setPlan(result.plan);});
    const start=()=>void act(async()=>{if(!plan||blocked)return;const next=await folderProductionStart(snapshot.sessionId,plan);if(live.current){setChosen(next.planId);setPlan(null);await refresh();}});
    const control=(action:"pause"|"resume"|"cancel")=>void act(async()=>{if(!current)return;await folderProductionControl(snapshot.sessionId,current.planId,action);await refresh();});
    const total=current?.rows.length??0,done=(current?.counts.completed??0)+(current?.counts.skipped??0),errors=(current?.counts.failed??0)+(current?.counts.blocked??0)+(current?.counts.reconciling??0);
    const planRows=(plan?.plan.targets??[]).map((row,i)=>{const pin=plan?.pins[i];return !pin||"blocked" in pin?{...row,disposition:"blocked" as const,reason:row.reason??(pin&&"blocked" in pin?pin.blocked:undefined)}:{...row,advisories:pin.advisories};});
    return <div className="studio-queue-bar relative shrink-0 border-t border-border bg-card" data-studio-queue-bar data-open={queueOpen} data-testid="folder-production-panel">
        <div className="studio-queue-anchor"><Button type="text" size="small" data-studio-queue-toggle aria-expanded={queueOpen} aria-controls="studio-queue-content" onClick={()=>setQueueOpen(v=>!v)}>{t("studioLayout.dramaQueue")} {queueOpen?"⌄":"⌃"}</Button></div>
        <div id="studio-queue-content" data-expanded={queueOpen}>
            {queueOpen&&<section data-studio-queue-panel className="border-b border-border p-2 text-xs">
                <div className="flex items-center gap-2 mb-1" role="tablist" aria-label={t("studioLayout.dramaQueue")}>{(["all","active","failed"] as const).map(value=><Button key={value} role="tab" aria-selected={filter===value} type={filter===value?"primary":"text"} size="small" onClick={()=>setFilter(value)}>{label("queue_"+value)}</Button>)}</div>
                {queueError&&<Alert type="warning" title={queueError}/>}
                <div className="max-h-48 overflow-auto" data-studio-queue-list>{rows.map(row=><button type="button" key={JSON.stringify([row.planId??"",row.episodeId,row.clipId,row.attemptId])} data-studio-queue-row={row.attemptId} data-studio-folder-queue-state={row.state} onClick={()=>setInspected(row)} className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 text-left rounded p-1 hover:bg-muted disabled:opacity-50"><span className="truncate">{rowLabel(row)}</span><span title={row.reason} className={row.state==="failed"?"truncate text-rose-400":queueException(row.state)?"truncate text-amber-500":"truncate text-muted-foreground"}>{row.reason??row.model}</span><Tag>{stateLabel(row.state)}{row.state==="running"&&row.progress!==undefined?` ${Math.round(row.progress*100)}%`:""}</Tag></button>)}</div>
                {!rows.length&&!queueError&&<p className="text-muted-foreground">{queue?label("queueEmpty"):t("studioLayout.queueNoData")}</p>}
            </section>}
        </div>
        <div data-studio-global-queue-summary role="region" aria-label={t("studioLayout.dramaQueue")} className="studio-queue-summary text-xs tabular-nums">
            {queue&&!queueError?<div className="studio-queue-counts" data-studio-global-counts>{([['running','queueRunning'],['waiting','queueWaiting'],['done','queueDone']] as const).map(([id,key])=><span key={id} data-studio-queue-count={id}>{t("studioLayout."+key)} <b>{counts[id]}</b></span>)}</div>:<span data-studio-queue-unavailable>{t(queueError?"studioLayout.queueUnavailable":"studioLayout.queueNoData")}</span>}
            <Button data-studio-global-failures type="text" size="small" onClick={()=>{setFilter("failed");setQueueOpen(true);}}>{label("productionExceptions")} {queue&&!queueError?counts.exceptions:"—"}</Button>
            <Button data-studio-queue-retry type="text" size="small" onClick={()=>show()}>{label(active?"productionProgress":"productionOpen")}</Button>
            {active&&<span data-studio-last-tick>{label("production_state_"+active.state)} {(active.counts.completed??0)+(active.counts.skipped??0)}/{active.rows.length}</span>}
        </div>
        <Modal open={!!detail} title={detail?rowLabel(detail):label("productionDetails")} onCancel={()=>setInspected(null)} footer={<>
            {detail?.reason&&<Button onClick={()=>void navigator.clipboard.writeText(detail.reason!)}>{label("queueCopyError")}</Button>}
            {detail&&ordinal.has(JSON.stringify([detail.episodeId,detail.clipId]))&&<Button onClick={()=>{onInspect(detail);setInspected(null);}}>{label("queueOpenClip")}</Button>}
            <Button onClick={()=>setInspected(null)}>{label("batchClose")}</Button>
        </>}>
            {detail&&<div className="space-y-2 text-sm"><Tag>{stateLabel(detail.state)}</Tag>
                <div>{detail.model}</div>
                {detail.reason?<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-border p-3" data-folder-queue-error>{detail.reason}</pre>:queueException(detail.state)?<p>{label("queueNoErrorReceipt")}</p>:null}
                <p className="break-all text-xs text-muted-foreground">{detail.taskId??detail.attemptId}</p>
                {detail.createdAt&&<time className="text-xs text-muted-foreground">{new Date(detail.createdAt).toLocaleString()}</time>}
            </div>}
        </Modal>
        <Modal open={open} title={label("productionTitle")} width={850} onCancel={()=>{if(!busy)setOpen(false);}} footer={<Button disabled={busy} onClick={()=>setOpen(false)}>{label("batchClose")}</Button>}>
            {(error||queueError)&&<Alert type="warning" title={error||queueError}/>}
            {current&&<section className="my-2 space-y-2 rounded border border-border p-3">
                {runs.length>1&&<Select className="w-full" value={current.planId} onChange={setChosen} options={runs.map(r=>({value:r.planId,label:label("production_state_"+r.state)+" · "+r.planId.slice(0,8)}))}/>}
                <div className="flex items-center justify-between"><Tag>{label("production_state_"+current.state)}</Tag><span>{label("productionCompleted")} {done}/{total} · {label("productionExceptions")} {errors}</span></div><Progress percent={total?Math.round(100*done/total):0}/>
                <div className="flex flex-wrap gap-2">{Object.entries(current.counts).map(([k,v])=><Tag key={k}>{label("production_row_"+k)} {v}</Tag>)}</div>
                <div className="flex gap-2">{current.state==="running"&&<Button disabled={busy} onClick={()=>control("pause")}>{label("productionPause")}</Button>}{current.state==="paused"&&<Button disabled={busy||blocked} onClick={()=>control("resume")}>{label("productionResume")}</Button>}{["running","paused"].includes(current.state)&&<Button danger disabled={busy} onClick={()=>Modal.confirm({title:label("productionCancel"),content:label("productionCancelHint"),onOk:()=>control("cancel")})}>{label("productionCancel")}</Button>}</div>
                <details><summary>{label("productionDetails")}</summary><div className="max-h-56 overflow-auto text-xs space-y-1">{current.rows.map(r=><p key={r.attemptId}>{snapshot.episodes[r.episodeId]?.title??r.episodeId} · {r.clipId} · {label("production_row_"+r.state)} {r.reason??""}</p>)}</div></details>
            </section>}
            {!active&&<section className="space-y-2"><p>{label("productionHint")}</p>{!plan?<><Select mode="multiple" virtual={false} className="w-full" placeholder={label("productionEpisodes")} disabled={busy} value={episodes} onChange={setEpisodes} options={snapshot.project.episodes.filter(id=>!snapshot.episodes[id]?.archivedAt).map(id=>({value:id,label:snapshot.episodes[id]?.title??id}))}/><div className="flex gap-2"><Select virtual={false} className="flex-1" placeholder={label("savedExecutionModel")} disabled={busy} value={model||undefined} allowClear onChange={v=>setModel(v??"")} options={models.map(m=>({value:m.id,label:m.name}))}/><Input value={size} disabled={busy} onChange={e=>setSize(e.target.value)} placeholder={label("executionSize")} className="!w-32"/></div><Button disabled={busy||blocked||!episodes.length} loading={busy} onClick={preview}>{label("preflight")}</Button></>:<><Alert type="info" title={`${label("productionPlan")} ${planRows.length} · ${label("production_row_pending")} ${planRows.filter(r=>r.disposition==="generate").length} · ${label("production_row_skipped")} ${planRows.filter(r=>r.disposition==="skip").length} · ${label("production_row_blocked")} ${planRows.filter(r=>r.disposition==="blocked").length}`} description={label("productionStartHint")}/><details open><summary>{label("productionDetails")}</summary><div className="max-h-40 overflow-auto text-xs">{planRows.map(r=><p key={r.episodeId+"/"+r.clipId}>{snapshot.episodes[r.episodeId]?.title??r.episodeId} · {r.clipId} · {r.model} · {r.disposition} {r.reason??""} {"advisories" in r&&r.advisories?.length?(" · "+r.advisories.map(f=>f.message).join("；")):""}</p>)}</div></details><div className="flex gap-2"><Button disabled={busy} onClick={()=>setPlan(null)}>{label("batchNewReview")}</Button><Button type="primary" loading={busy} disabled={blocked||busy||!planRows.some(r=>r.disposition==="generate")} onClick={start}>{label("productionStart")}</Button></div></>}</section>}
        </Modal>
    </div>;
}

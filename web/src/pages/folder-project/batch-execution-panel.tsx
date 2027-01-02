import {useEffect,useRef,useState} from "react";
import {Alert,Button,Checkbox,Input,Modal,Select,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {getBackendUrl} from "@/services/backend-api";
import {folderModels,previewFolderBatch,submitFolderBatch,folderHistoryMedia,type FolderSnapshot,type FolderBatchPreview,type FolderBatchResult} from "@/services/folder-project-api";

type Clip={id:string;title:string};
export function FolderBatchExecutionPanel({snapshot,episodeId,clips,enabled,selectedOnly=false}:{selectedOnly?:boolean;snapshot:FolderSnapshot;episodeId:string;clips:Clip[];enabled:boolean}){
    const {t}=useTranslation(),label=(key:string)=>t("folderProject."+key);
    const [open,setOpen]=useState(false),[models,setModels]=useState<{id:string;name:string}[]>([]),[model,setModel]=useState(""),[size,setSize]=useState(""),[ids,setIds]=useState<string[]>([]);
    const [autoSelect,setAutoSelect]=useState(false);
    const [preview,setPreview]=useState<FolderBatchPreview|null>(null),[result,setResult]=useState<FolderBatchResult|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const live=useRef(true),locked=useRef(false),base=useRef(getBackendUrl());
    const storageKey="folder-batch-review-v1:"+JSON.stringify([base.current,snapshot.directory,snapshot.project.id,episodeId,...(selectedOnly?[clips.map(c=>c.id)]:[])]);
    const stillHere=()=>live.current&&base.current===getBackendUrl();
    useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
    const act=async(work:()=>Promise<void>)=>{
        if(locked.current||!stillHere())return;
        locked.current=true;setBusy(true);setError("");
        try{await work();}catch(e){if(stillHere())setError(e instanceof Error?e.message:String(e));}
        finally{locked.current=false;if(stillHere())setBusy(false);}
    };
    const start=()=>{setOpen(true);void act(async()=>{
        if(selectedOnly)setIds(clips.map(c=>c.id));
        const saved=localStorage.getItem(storageKey);
        if(saved){const p=JSON.parse(saved) as FolderBatchPreview;if(p.plan?.projectId===snapshot.project.id&&p.plan.requests.every(r=>r.episodeId===episodeId&&(!selectedOnly||clips.some(c=>c.id===r.clipId)))){setPreview(p);setIds(p.plan.requests.map(r=>r.clipId));setModel(p.plan.requests.every(r=>r.useSavedModel)?"":p.plan.requests[0].model);setSize(p.plan.requests[0].size??"");setAutoSelect(p.plan.requests.every(r=>!!r.selectIfUnchanged));}}
        const {models:next}=await folderModels(snapshot.sessionId);if(stillHere())setModels(next);
    });};
    const inspect=()=>void act(async()=>{
        if(!enabled)return;
        const plan=await previewFolderBatch(snapshot.sessionId,{episodeId,clipIds:ids,...(model?{model}:{}),...(size.trim()?{size:size.trim()}:{}) ,...(autoSelect?{selectIfUnchanged:true}:{})});
        if(stillHere()){if(plan.plan)localStorage.setItem(storageKey,JSON.stringify(plan));setPreview(plan);setResult(null);}
    });
    const submit=()=>void act(async()=>{
        if(!enabled||!preview?.plan)return;
        const response=await submitFolderBatch(snapshot.sessionId,preview.plan);
        if(stillHere())setResult(response);
    });
    const reset=()=>{localStorage.removeItem(storageKey);setPreview(null);setResult(null);setError("");};
    const reviewed=!!preview?.plan,ready=preview?.plan?.requests.length??0;
    return <>
        <Button data-studio-segment-batch-generate={selectedOnly||undefined} disabled={!enabled||!clips.length} onClick={start}>{label("batchExecution")}</Button>
        <Modal open={open} title={label("batchExecution")} width={850} onCancel={()=>{if(!busy)setOpen(false);}} footer={[
            <Button key="close" disabled={busy} onClick={()=>setOpen(false)}>{label("batchClose")}</Button>,
            <Button key="reset" disabled={busy||!preview} onClick={reset}>{label("batchNewReview")}</Button>,
            reviewed?<Button key="submit" type="primary" loading={busy} disabled={busy||!enabled||!ready} aria-label={`${label(result?"batchResume":"batchSubmit")} (${ready})`} onClick={submit}>{label(result?"batchResume":"batchSubmit")} ({ready})</Button>
                :<Button key="preview" type="primary" loading={busy} disabled={busy||!enabled||!ids.length||ids.length>64} onClick={inspect}>{label("preflight")}</Button>
        ]}>
            <p className="mb-2 text-sm text-muted-foreground">{label("batchHint")}</p>
            {error&&<Alert type="error" title={error}/>}
            {!reviewed&&<div className="space-y-2"><Checkbox checked={autoSelect} disabled={busy} onChange={e=>setAutoSelect(e.target.checked)}>{label("selectIfUnchanged")}</Checkbox>
                <Select mode="multiple" virtual={false} aria-label={label("batchClips")} className="w-full" placeholder={label("batchClips")} disabled={busy||selectedOnly} value={ids} onChange={setIds} options={clips.map(c=>({value:c.id,label:c.title}))}/>
                <div className="flex gap-2"><Select virtual={false} aria-label={label("executionModel")} className="flex-1" placeholder={label("savedExecutionModel")} value={model||undefined} allowClear disabled={busy} onChange={v=>setModel(v??"")} options={models.map(m=>({value:m.id,label:m.name}))}/>
                <Input aria-label={label("executionSize")} className="!w-32" placeholder={label("executionSize")} value={size} disabled={busy} onChange={e=>setSize(e.target.value)}/></div>
            </div>}
            {preview&&<div className="mt-3 space-y-2 max-h-[55vh] overflow-auto">
                <p>{label("batchReady")}: {ready} / {preview.rows.length}</p>{preview.plan?.requests.some(r=>r.selectIfUnchanged)&&<p className="text-xs">{label("selectIfUnchanged")}</p>}
                {preview.rows.map(r=>{
                    const status=result?.rows.find(x=>x.clipId===r.clipId);
                    return <details key={r.clipId} className="rounded border border-border p-2" open={r.error||status?.error?true:undefined}>
                        <summary>{clips.find(c=>c.id===r.clipId)?.title??r.clipId} · <Tag color={r.error||status?.error?"orange":"green"}>{r.error||status?.error?label("batchBlocked"):status?.result?.status??label("batchReviewed")}</Tag></summary>
                        {(r.error||status?.error)&&<p className="text-xs text-orange-500">{r.error||status?.error}</p>}
                        {r.preview&&<><p className="text-xs">{r.preview.input.engineModel} · {r.preview.input.clip.seconds}s · {r.preview.input.size??label("modelDefault")}</p>
                            {r.preview.input.tailFrame&&<p className="text-xs" title={r.preview.input.tailFrame.artifactSha256}>{label("verifiedTailFrame")} · {r.preview.input.tailFrame.fromClipId} · first_frame</p>}<pre className="whitespace-pre-wrap text-xs max-h-40 overflow-auto">{r.preview.input.clip.compiledPrompt}</pre>
                            <div className="grid grid-cols-4 gap-2">{r.preview.input.clip.references.map(ref=><div key={ref.picture}><img className="aspect-video w-full object-contain" src={folderHistoryMedia(snapshot.sessionId,{episodeId:r.episodeId,clipId:r.clipId},ref)} alt={ref.name}/><span className="text-xs">{ref.picture} · {ref.name}</span></div>)}</div>
                            {r.preview.input.clip.warnings.map(w=><p key={w} className="text-xs text-orange-500">{w}</p>)}</>}
                        {status?.result&&<p className="break-all text-xs">{status.result.attempt.taskId}</p>}
                    </details>;
                })}
            </div>}
        </Modal>
    </>;
}

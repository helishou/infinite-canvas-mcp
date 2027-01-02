import {useCallback,useEffect,useRef,useState} from "react";
import {Alert,Button,Checkbox,Input,Modal,Select,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {cancelBackendTask,getBackendUrl} from "@/services/backend-api";
import {folderModels,folderHistory,previewFolderRun,submitFolderRun,captureFolderTake,closeFolderUnsubmitted,reclaimFolderRun,recordFolderLocalTake,adoptFolderTake,folderHistoryMedia,type FolderSnapshot,type FolderPreviewRequest,type FolderExecutionPreview,type FolderHistory,type FolderAttempt,type FolderTake} from "@/services/folder-project-api";

const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
export function FolderExecutionPanel({snapshot,episodeId,clipId,hasDraft,selected,accept,enabled}:{snapshot:FolderSnapshot;episodeId:string;clipId:string;hasDraft:boolean;selected:boolean;accept:(next:FolderSnapshot)=>void;enabled:boolean}){
    const {t}=useTranslation(),label=(k:string)=>t("folderProject."+k);
    const [models,setModels]=useState<{id:string;name:string}[]>([]),[model,setModel]=useState(""),[size,setSize]=useState("");
    const [history,setHistory]=useState<FolderHistory|null>(null),[preview,setPreview]=useState<{request:FolderPreviewRequest;plan:FolderExecutionPreview;attemptId:string}|null>(null);
    const [autoSelect,setAutoSelect]=useState(false);
    const [previewTake,setPreviewTake]=useState<FolderTake|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const taskBusy=useRef(false),live=useRef(true),base=useRef(getBackendUrl()),historyEpoch=useRef(0),target={episodeId,clipId};
    const stillHere=()=>live.current&&base.current===getBackendUrl();
    const refresh=useCallback(async(signal?:AbortSignal)=>{
        if(!live.current||base.current!==getBackendUrl())return;
        try{const epoch=++historyEpoch.current,next=await folderHistory(snapshot.sessionId,{episodeId,clipId},signal);if(live.current&&!signal?.aborted&&base.current===getBackendUrl()&&historyEpoch.current===epoch)setHistory(next);}
        catch(e){if(live.current&&!signal?.aborted)setError(errorText(e));}
    },[snapshot.sessionId,episodeId,clipId]);
    useEffect(()=>{
        live.current=true;const controller=new AbortController();
        void folderModels(snapshot.sessionId).then(r=>{if(!controller.signal.aborted)setModels(r.models);}).catch(()=>{/* optional older Backend remains edit-only */});
        let polling=false;const tick=()=>{if(!document.hidden&&!taskBusy.current&&!polling){polling=true;void refresh(controller.signal).finally(()=>{polling=false;});}};
        tick();const timer=window.setInterval(tick,4000);return()=>{live.current=false;controller.abort();window.clearInterval(timer);};
    },[snapshot.sessionId,refresh]);
    const act=async(work:()=>Promise<void>)=>{
        if(taskBusy.current||!enabled||!stillHere())return;
        taskBusy.current=true;historyEpoch.current++;setBusy(true);setError("");
        try{await work();if(stillHere())await refresh();}
        catch(e){if(stillHere())setError(errorText(e));}
        finally{taskBusy.current=false;if(stillHere())setBusy(false);}
    };
    const preflight=()=>act(async()=>{
        const input={...target,...(model?{model}:{useSavedModel:true as const}),...(size.trim()?{size:size.trim()}:{})};
        const plan=await previewFolderRun(snapshot.sessionId,input);
        const request={...input,model:plan.input.model,size:plan.input.size};
        if(stillHere()){setAutoSelect(false);setPreview({request,plan,attemptId:crypto.randomUUID()});}
    });
    const run=(p:NonNullable<typeof preview>)=>act(async()=>{
        await submitFolderRun(snapshot.sessionId,{...p.request,expectedHash:p.plan.inputHash,attemptId:p.attemptId,...(autoSelect&&p.plan.selectionVersion?{selectIfUnchanged:{selectionVersion:p.plan.selectionVersion}}:{})});
        if(stillHere())setPreview(null);
    });
    const resume=(a:FolderAttempt)=>act(async()=>{
        await submitFolderRun(snapshot.sessionId,{...target,model:a.input.model,...(a.useSavedModel?{useSavedModel:true as const}:{}),size:a.input.size,expectedHash:a.inputHash,attemptId:a.id,...(a.selectIfUnchanged?{selectIfUnchanged:a.selectIfUnchanged}:{})});
    });
    const blocked=history?.attempts.some(a=>a.pending||["queued","running","awaiting_confirmation"].includes(a.status)||a.status==="relocated"&&!history.takes.some(t=>t.attemptId===a.id));
    const showTake=(take:FolderTake)=>{setPreviewTake(take);};
    return <section className="rounded-lg border border-border bg-card p-3 space-y-2" data-testid="folder-execution" data-enabled={enabled} data-history-ready={!!history} data-blocked={!!blocked} data-has-draft={hasDraft} data-busy={busy}>
        <h3 className="font-semibold">{label("execution")}</h3>
        {error&&<Alert type="warning" showIcon title={error} closable onClose={()=>setError("")}/>}
        <div className="flex flex-wrap gap-2">
            <Select aria-label={label("executionModel")} placeholder={label("savedExecutionModel")} value={model||undefined} allowClear disabled={busy} className="min-w-36 flex-1" onChange={v=>setModel(v??"")} options={models.map(m=>({value:m.id,label:m.name}))}/>
            <Input aria-label={label("executionSize")} placeholder={label("executionSize")} className="!w-32" value={size} onChange={e=>setSize(e.target.value)} disabled={busy}/>
        </div>
        <p className="text-xs text-muted-foreground">{label("executionHint")}</p>
        {hasDraft&&<p className="text-xs text-orange-500">{label("saveBeforeRun")}</p>}
        <Button data-testid="folder-preflight" disabled={!enabled||!history||!!blocked||hasDraft||busy} loading={busy} onClick={preflight}>{label("preflight")}</Button>
        <h4 className="mt-3 font-medium">{label("attempts")}</h4>
        {history?.attempts.length?history.attempts.map(a=>{
            const captured=history.takes.some(t=>t.attemptId===a.id);
            return <div key={a.id} className="rounded border border-border p-2 text-xs">
                <div className="flex flex-wrap gap-2 items-center"><Tag>{label("status_"+a.status)}</Tag><span>{a.input.model}</span><span>{Math.round(a.progress*100)}%</span></div>
                {a.capture&&<p className="text-xs">{label("capture_"+a.capture.state)}{a.capture.reason?" · "+a.capture.reason:""}</p>}<p className="break-all text-muted-foreground">{a.taskId}</p>{a.error&&<p className="break-words text-orange-500">{a.error}</p>}
                <details><summary>{label("frozenInput")}</summary><p>{a.input.clip.seconds}s · {a.input.engineModel} · {a.input.size||label("modelDefault")}</p>{a.input.tailFrame&&<p title={a.input.tailFrame.artifactSha256}>{label("verifiedTailFrame")} · {a.input.tailFrame.fromClipId} · first_frame</p>}<pre className="max-h-40 overflow-auto whitespace-pre-wrap">{a.input.clip.compiledPrompt}</pre><p>{a.input.clip.references.map(r=>{const lookName=(snapshot.assets[r.assetId]?.looks?.[r.lookId] as any)?.name||r.lookId;return r.picture+" · "+r.name+" ("+lookName+")";}).join(" / ")}</p></details>
                <div className="flex flex-wrap gap-1">
                    {a.status==="registered"&&<Button size="small" disabled={!enabled||busy||hasDraft} onClick={()=>resume(a)}>{label("resumeAttempt")}</Button>}
                    {["queued","running","awaiting_confirmation"].includes(a.status)&&<Button size="small" danger disabled={!enabled||busy} onClick={()=>act(async()=>{await cancelBackendTask(a.taskId);})}>{label("cancelRun")}</Button>}
                    {a.canCloseUnsubmitted&&<Button size="small" disabled={!enabled||busy} onClick={()=>act(async()=>{await closeFolderUnsubmitted(snapshot.sessionId,target,a.id);})}>{label("closeUnsubmitted")}</Button>}
                    {a.canReclaim&&<Button size="small" disabled={!enabled||busy} onClick={()=>act(async()=>{await reclaimFolderRun(snapshot.sessionId,target,a.id);})}>{label("reconcile")}</Button>}
                    {a.status==="succeeded"&&!captured&&<Button size="small" disabled={!enabled||busy} onClick={()=>act(async()=>{await captureFolderTake(snapshot.sessionId,target,a.id);})}>{label("captureTake")}</Button>}
                </div>
            </div>;
        }):<p className="text-xs text-muted-foreground">{label("noAttempts")}</p>}
        <div className="flex items-center justify-between gap-2"><h4 className="font-medium">{label("historyTakes")}</h4>
            {selected&&<Button size="small" disabled={!enabled||busy||!history} onClick={()=>act(async()=>{await recordFolderLocalTake(snapshot.sessionId,target);})}>{label("recordLocal")}</Button>}</div>
        {history?.takes.map(take=><div key={take.id} className="rounded border border-border p-2 text-xs">
            <div className="flex flex-wrap gap-1"><Tag>{take.inherited?label("inheritedSource"):take.source==="local"?label("localSource"):label(take.verified?"verifiedSource":"portableSource")}</Tag>{take.selected&&<Tag color="green">{label("currentTake")}</Tag>}
                {take.inputOutdated&&<Tag color="orange">{label("oldInputs")}</Tag>}{!take.available&&<Tag color="red">{label("unavailable")}</Tag>}</div>
            <p>{take.createdAt}</p><div className="flex gap-1 mt-1">
                <Button size="small" disabled={!take.available} onClick={()=>showTake(take)}>{label("viewTake")}</Button>
                <Button size="small" disabled={!take.available||take.selected||!enabled||busy||hasDraft} onClick={()=>act(async()=>{
                    const next=await adoptFolderTake(snapshot.sessionId,target,take.id,history);
                    if(stillHere())accept(next);
                })}>{label("adoptTake")}</Button></div>
        </div>)}
        <Modal open={!!preview} width={760} title={label("confirmExecution")} onCancel={()=>{if(!busy)setPreview(null);}} confirmLoading={busy}
            okText={label("generateOne")} okButtonProps={{disabled:hasDraft||!enabled}} onOk={()=>{if(preview)void run(preview);}}>
            {preview&&<><p>{preview.plan.input.engineModel} · {preview.plan.input.clip.seconds}s · {preview.plan.input.size||label("modelDefault")}</p>
                {preview.plan.input.tailFrame&&<Alert type="info" title={`${label("verifiedTailFrame")} · ${preview.plan.input.tailFrame.fromClipId} · first_frame`} description={preview.plan.input.tailFrame.artifactSha256}/>}<p className="text-sm">{label("oneClipOnly")}</p>{preview.plan.selectionVersion&&<Checkbox checked={autoSelect} disabled={busy} onChange={e=>setAutoSelect(e.target.checked)}>{label("selectIfUnchanged")}</Checkbox>}<pre className="my-2 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">{preview.plan.input.clip.compiledPrompt}</pre>
                <div className="grid grid-cols-3 gap-2">{preview.plan.input.clip.references.map(r=><div key={r.picture}><img alt={r.name} className="aspect-video w-full object-contain bg-muted" src={folderHistoryMedia(snapshot.sessionId,target,r)}/><p className="text-xs">{r.picture} · {r.name}</p></div>)}</div>
                {preview.plan.input.clip.warnings.map(w=><p key={w} className="text-orange-500 text-xs">{w}</p>)}
                {error&&<Alert type="warning" title={error}/>}</>}
        </Modal>
        <Modal open={!!previewTake} title={label("viewTake")} width={800} footer={null} onCancel={()=>setPreviewTake(null)}>
            {previewTake&&<video key={previewTake.id} className="w-full bg-black" controls src={folderHistoryMedia(snapshot.sessionId,target,previewTake)}/>}
        </Modal>
    </section>;
}

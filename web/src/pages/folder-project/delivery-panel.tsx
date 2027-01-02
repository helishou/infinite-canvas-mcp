import {useEffect,useRef,useState} from "react";
import {Alert,Button,Checkbox,Input,Modal,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {exportFolderDelivery,previewFolderDelivery,importFolderDelivery,startFolderFinalExport,folderFinalExportStatus,folderFinalDownloadUrl,
    type FolderSnapshot,type FolderDeliveryPreview,type FolderFinalIdentity,type FolderFinalExportState} from "@/services/folder-project-api";

import {normalizeDraftRoot} from "@/lib/jianying-draft";
import type {JianyingLocalImportResult} from "@/services/backend-api";

type Kind="jianying"|"mp4"|"local";
const rootKey="drama-studio:jianying-root";
function savedRoot(){try{return localStorage.getItem(rootKey)??"";}catch{return "";}}
function validRoot(value:string){try{return normalizeDraftRoot(value);}catch{return "";}}
const active=(state?:FolderFinalExportState)=>!state||["queued","running","awaiting_confirmation"].includes(state.status)||(state.status==="succeeded"&&!state.receipt);
function loadIdentity(key:string,episodeId:string):FolderFinalIdentity|undefined{
    try{const r=JSON.parse(localStorage.getItem(key)??"null");if(r?.episodeId===episodeId&&/^[a-f0-9]{64}$/.test(r.revision)&&/^[a-f0-9-]{36}$/i.test(r.attemptId))return r;}catch{/* optional view recovery */}
}

export function FolderDeliveryPanel({snapshot,episodeId,enabled}:{snapshot:FolderSnapshot;episodeId:string;enabled:boolean}){
    const {t}=useTranslation(),label=(k:string)=>t("folderProject."+k);
    const storageKey=JSON.stringify(["folder-final-export",snapshot.directory,snapshot.project.id,episodeId]);
    const [review,setReview]=useState<{preview:FolderDeliveryPreview;unknownInputs:number;sourceRevision:string;kind:Kind;draftRoot?:string}|null>(null),[allow,setAllow]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const [localOpen,setLocalOpen]=useState(false),[draftRoot,setDraftRoot]=useState(savedRoot),[imported,setImported]=useState<JianyingLocalImportResult|null>(null);
    const [identity,setIdentity]=useState<FolderFinalIdentity|undefined>(()=>loadIdentity(storageKey,episodeId));
    const [finalState,setFinalState]=useState<FolderFinalExportState>(),[statusError,setStatusError]=useState(""),[check,setCheck]=useState(0);
    const inFlight=useRef(false);
    const act=async(fn:()=>Promise<void>)=>{if(!enabled||inFlight.current)return;inFlight.current=true;setBusy(true);setError("");try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{inFlight.current=false;setBusy(false);}};
    const remember=(next:FolderFinalIdentity)=>{
        setIdentity(next);setFinalState(undefined);setStatusError("");
        try{localStorage.setItem(storageKey,JSON.stringify(next));}catch{/* accepted receipts remain in the Backend and exports directory */}
    };
    useEffect(()=>{
        if(!identity||busy||!active(finalState))return;
        const controller=new AbortController();
        let timer:ReturnType<typeof setTimeout>|undefined;
        const read=async()=>{
            try{
                const result=await folderFinalExportStatus(snapshot.sessionId,identity,controller.signal);
                if(controller.signal.aborted)return;
                setFinalState(result);setStatusError("");
                if(active(result))timer=setTimeout(read,1500);
            }catch(e){
                if(!controller.signal.aborted)setStatusError(e instanceof Error?e.message:String(e));
            }
        };
        void read();return()=>{controller.abort();if(timer)clearTimeout(timer);};
        // The polling loop owns transitions, and a new identity or explicit
        // status check always replaces that loop. A failed read does not submit.
    },[snapshot.sessionId,identity,busy,check]);
    const valid=!!review&&(review.kind!=="local"||review.draftRoot===validRoot(draftRoot))&&review.sourceRevision===snapshot.revision&&review.preview.totalSegments>0&&review.preview.missingSegments===0&&review.preview.mediaBytes<=8*1024*1024*1024&&(!review.unknownInputs&&!review.preview.staleSegments||allow);
    const prepare=(kind:Kind)=>void act(async()=>{
        const root=kind==="local"?validRoot(draftRoot):undefined;
        if(kind==="local"&&!root)throw Error(label("localDraftRootInvalid"));
        const result=await previewFolderDelivery(snapshot.sessionId,episodeId,root);
        setAllow(false);setReview({...result,sourceRevision:snapshot.revision,kind,draftRoot:root});
    });
    const retryStatus=()=>{setFinalState(undefined);setStatusError("");setCheck(x=>x+1);};
    const pending=!!identity&&active(finalState);
    const download=()=>{
        if(!identity||finalState?.status!=="succeeded"||!finalState.receipt)return;
        const a=document.createElement("a");a.href=folderFinalDownloadUrl(snapshot.sessionId,identity);a.download="episode.mp4";a.click();
    };
    return <>
        <Button disabled={!enabled||busy} onClick={()=>prepare("jianying")}>{label("delivery")}</Button>
        <Button disabled={!enabled||busy} onClick={()=>{setReview(null);setError("");setLocalOpen(true);}}>{label("localDraftCreate")}</Button>
        {imported&&<Alert type="success" title={label("localDraftRegistered")} description={<><div>{imported.name} · {imported.clips} · {(imported.durationUs/1e6).toFixed(2)}s</div><div className="break-all">{imported.folder}</div></>}/>}
        <Button disabled={!enabled||busy||pending} onClick={()=>prepare("mp4")}>{label("composeMp4")}</Button>
        {pending&&<Tag>{label("composePending")}{typeof finalState?.progress==="number"?" "+Math.round(finalState.progress*100)+"%":""}</Tag>}
        {identity&&(!finalState||!!statusError)&&<Button disabled={busy} onClick={retryStatus}>{label("checkExport")}</Button>}
        {finalState?.status==="succeeded"&&finalState.receipt&&<Button onClick={download}>{label("downloadMp4")}</Button>}
        {finalState?.receipt&&<Tag title={finalState.receipt.file}>{label("portableExport")} · {(finalState.receipt.durationMs/1000).toFixed(2)}s</Tag>}
        {finalState&&["failed","cancelled","not_submitted"].includes(finalState.status)&&<Alert type="warning" title={finalState.error||label("exportNotComplete")}/>}
        {statusError&&<Alert type="warning" title={statusError}/>}
        {!review&&!localOpen&&error&&<Alert type="error" title={error}/>}
        <Modal open={!!review||localOpen} title={label(localOpen?"localDraftCreate":review?.kind==="mp4"?"composeMp4":"delivery")} width={640} onCancel={()=>{if(!busy){setReview(null);setLocalOpen(false);}}} okText={label(localOpen?(review?"localDraftCreate":"localDraftCheck"):review?.kind==="mp4"?"composeMp4":"exportDelivery")} okButtonProps={{disabled:!enabled||(localOpen&&!review?!validRoot(draftRoot):!valid)}} confirmLoading={busy}
            onOk={()=>{if(localOpen&&!review){prepare("local");return;}void act(async()=>{
                if(!review||!valid)return;
                if(review.kind==="mp4"){
                    // Save the original attempt before POST. An ambiguous network
                    // response must only be reconciled, never silently retried.
                    const next=identity&&identity.revision===review.preview.revision&&finalState?.status==="not_submitted"
                        ?identity:{episodeId,revision:review.preview.revision,attemptId:crypto.randomUUID()};
                    remember(next);setReview(null);
                    const state=await startFolderFinalExport(snapshot.sessionId,{...next,allowHistorical:allow});
                    setFinalState(state);
                    return;
                }
                if(review.kind==="local"){
                    let result:JianyingLocalImportResult;
                    try{
                        ({result}=await importFolderDelivery(snapshot.sessionId,{episodeId,draftRoot:review.draftRoot!,revision:review.preview.revision,allowHistorical:allow}));
                    }catch(e){
                        setReview(null);
                        throw Error(label("localDraftCheckExisting")+" "+(e instanceof Error?e.message:String(e)));
                    }
                    if(!result.registered)throw Error(label("localDraftNotRegistered"));
                    setImported(result);setLocalOpen(false);setReview(null);
                    try{localStorage.setItem(rootKey,review.draftRoot!);}catch{/* optional view preference */}
                    return;
                }
                const blob=await exportFolderDelivery(snapshot.sessionId,episodeId,review.preview.revision,allow);const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="jianying-draft.zip";a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);setReview(null);
            });}}>
            {localOpen&&<div className="space-y-2 pb-3">
                <p>{label("localDraftHint")}</p>
                <label className="block">{label("localDraftRoot")}<Input aria-label={label("localDraftRoot")} value={draftRoot} disabled={busy} onChange={e=>{setDraftRoot(e.target.value);setReview(null);setAllow(false);setError("");}} spellCheck={false}/></label>
                {draftRoot&&!validRoot(draftRoot)&&<Alert type="warning" title={label("localDraftRootInvalid")}/>}
            </div>}
            {localOpen&&review&&review.sourceRevision!==snapshot.revision&&<Button disabled={busy} onClick={()=>prepare("local")}>{label("localDraftCheck")}</Button>}
            {review&&<div className="space-y-3"><p>{label(review.kind==="mp4"?"composeHint":"deliveryHint")}</p><Tag>{review.preview.availableSegments}/{review.preview.totalSegments}</Tag><Tag>{(review.preview.durationMs/1000).toFixed(2)}s</Tag>
                {review.kind!=="mp4"&&<><Tag>{label("subtitleCount")} {review.preview.captionCount}</Tag>
                {!!review.preview.subtitleReport?.unresolvedLines&&<Tag color="orange">{label("subtitleUnresolved")} {review.preview.subtitleReport.unresolvedLines}</Tag>}</>}
                <div className="max-h-64 overflow-auto">{review.preview.segments.map(s=><div key={s.index} className="border-b border-border py-1">{s.index+1}. {s.title} · {s.included?(s.durationMs/1000).toFixed(2)+"s":s.reason}{s.stale&&" · "+label("oldInputs")}</div>)}</div>
                {review.preview.warnings.map(w=><p className="text-orange-500" key={w}>{w}</p>)}{(review.unknownInputs>0||review.preview.staleSegments>0)&&<Checkbox checked={allow} onChange={e=>setAllow(e.target.checked)}>{label("allowHistorical")} ({review.unknownInputs+review.preview.staleSegments})</Checkbox>}
                {review.sourceRevision!==snapshot.revision&&<Alert type="warning" title={label("externalPending")}/>}
            </div>}
            {error&&<Alert type="error" title={error}/>}
        </Modal>
    </>;
}

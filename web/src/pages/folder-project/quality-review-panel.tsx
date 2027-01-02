import {useEffect,useRef,useState} from "react";
import {Alert,Button,Input,Modal,Select,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {folderMedia,folderQualityReview,recordFolderQuality,type FolderSnapshot,type FolderQualityReport,type FolderQualityRow,type FolderManualReviewDecision} from "@/services/folder-project-api";

/** Manual review of exact selected bytes. No DB drama endpoints and no
 * claim that human review is model vision or speech recognition. */
export function FolderQualityReviewPanel({snapshot,episodeId}:{snapshot:FolderSnapshot;episodeId:string}){
    const {t}=useTranslation(),label=(key:string)=>t("folderProject."+key);
    const [opened,setOpened]=useState(false),[report,setReport]=useState<FolderQualityReport|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const [selected,setSelected]=useState<string|null>(null),[reviewBasis,setReviewBasis]=useState<string|null>(null),[note,setNote]=useState(""),[dimension,setDimension]=useState<"visual"|"audio">("visual"),[decision,setDecision]=useState<FolderManualReviewDecision>("uncertain");
    const row=report?.rows.find(r=>r.clipId===selected);const ep=snapshot.episodes[episodeId];
    const generation=useRef(0),live=useRef(true);useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
    const refresh=async()=>{const token=++generation.current;setBusy(true);setError("");try{const next=await folderQualityReview(snapshot.sessionId,episodeId);if(live.current&&token===generation.current)setReport(next);}catch(e){if(live.current&&token===generation.current){setError(e instanceof Error?e.message:String(e));setReport(null);}}finally{if(live.current&&token===generation.current)setBusy(false);}};
    useEffect(()=>{if(opened)void refresh();},[opened,snapshot.sessionId,episodeId,snapshot.revision]);
    const current=(r:FolderQualityRow)=>{const selection=ep?.selections[r.clipId];return !!selection&&!!r.selection&&selection.file===r.selection.file&&selection.takeId===r.selection.takeId&&snapshot.media.find(m=>m.file===selection.file)?.sha256===r.selection.sha256;};
    const review=(r:FolderQualityRow)=>{setReviewBasis(r.basis??null);setSelected(r.clipId);setNote("");setDimension("visual");setDecision("uncertain");};
    const submit=async()=>{if(!row?.basis||row.basis!==reviewBasis||!current(row)||busy)return;setBusy(true);setError("");try{await recordFolderQuality(snapshot.sessionId,{episodeId,clipId:row.clipId,basis:row.basis,dimension,decision,note,operationId:crypto.randomUUID()});if(live.current){setSelected(null);await refresh();}}catch(e){if(live.current)setError(e instanceof Error?e.message:String(e));}finally{if(live.current)setBusy(false);}};
    const rows=report?.rows??[];
    return <section data-testid="folder-quality-review" data-studio-quality-review className="space-y-2 rounded-lg border border-border bg-card/50 p-3 text-xs">
        <div className="flex items-center justify-between"><strong className="text-sm">{t("qualityReview.title")}</strong><Button size="small" onClick={()=>setOpened(o=>!o)}>{t(opened?"qualityReview.collapse":"qualityReview.load")}</Button></div>
        <p className="text-muted-foreground">{label("manualQualityHint")}</p>
        {opened&&<>
            <div className="flex flex-wrap items-center justify-between gap-2"><span>{label("manualQualityTotal")} {rows.length} · {label("manualQualityVerified")} {rows.filter(r=>r.archiveState==="verified_bytes"&&current(r)).length} · {label("manualQualityVisual")} {rows.filter(r=>r.visual.state==="manual_observed"&&current(r)).length} · {label("manualQualityAudio")} {rows.filter(r=>r.audio.state==="manual_observed"&&current(r)).length}</span><Button size="small" loading={busy} onClick={()=>void refresh()}>{t("qualityReview.refresh")}</Button></div>
            {error&&<Alert type="warning" title={error}/>}
            <div className="max-h-[45vh] overflow-auto space-y-2">{rows.map((r,i)=><div key={r.clipId} className="rounded border border-border p-2 space-y-1" data-studio-quality-segment={r.clipId}>
                <div className="flex items-center justify-between"><strong>{t("studioLayout.finalSegmentNumber",{segment:i+1})}</strong><Button size="small" disabled={!r.basis||!current(r)||busy||!folderMedia(snapshot,r.selection?.file??"")} onClick={()=>review(r)}>{label("manualQualityOpen")}</Button></div>
                <div><Tag>{label("archive_"+r.archiveState)}</Tag><Tag>{label("input_"+r.inputState)}</Tag><Tag>{label("provenance_"+r.provenance)}</Tag></div>
                <p>{label("manualQualityVisual")}: {label("manual_state_"+(current(r)?r.visual.state:"stale"))} · {label("manualQualityAudio")}: {label("manual_state_"+(current(r)?r.audio.state:"stale"))}</p>
                {r.visual.receipt?.note&&<p className="break-words">{r.visual.receipt.note}</p>}{r.audio.receipt?.note&&<p className="break-words">{r.audio.receipt.note}</p>}
                {r.issues.length>0&&<details><summary>{t("qualityReview.provenance")}</summary>{r.issues.map(issue=><p key={issue}>{issue}</p>)}</details>}
            </div>)}</div>
        </>}
        <Modal open={!!row} title={label("manualQualityOpen")} onCancel={()=>setSelected(null)} onOk={()=>void submit()} okButtonProps={{disabled:!row?.basis||row.basis!==reviewBasis||!row||!current(row)||busy}} confirmLoading={busy} okText={label("manualQualitySave")}>
            {row&&<div className="space-y-2"><video key={row.basis} className="w-full bg-black" controls src={folderMedia(snapshot,row.selection?.file??"")}/>{row.basis!==reviewBasis&&<Alert type="warning" title={label("manualQualityChanged")}/>}<p>{label("manualQualityDecisionHint")}</p><Select virtual={false} className="w-full" value={dimension} onChange={setDimension} options={[{value:"visual",label:label("manualQualityVisual")},{value:"audio",label:label("manualQualityAudio")}]}/><Select virtual={false} className="w-full" value={decision} onChange={setDecision} options={(["acceptable","needs_repair","uncertain"] as const).map(v=>({value:v,label:label("manual_decision_"+v)}))}/><Input.TextArea maxLength={4096} value={note} onChange={e=>setNote(e.target.value)} placeholder={label("manualQualityNote")}/></div>}
        </Modal>
    </section>;
}

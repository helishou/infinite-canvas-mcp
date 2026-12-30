import {useState} from "react";
import {Alert,Button,Checkbox,Modal,Tag} from "antd";
import {useTranslation} from "react-i18next";
import {exportFolderDelivery,previewFolderDelivery,type FolderSnapshot,type FolderDeliveryPreview} from "@/services/folder-project-api";
export function FolderDeliveryPanel({snapshot,episodeId,enabled}:{snapshot:FolderSnapshot;episodeId:string;enabled:boolean}){
    const {t}=useTranslation(),label=(k:string)=>t("folderProject."+k);
    const [review,setReview]=useState<{preview:FolderDeliveryPreview;unknownInputs:number;sourceRevision:string}|null>(null),[allow,setAllow]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const act=async(fn:()=>Promise<void>)=>{if(!enabled||busy)return;setBusy(true);setError("");try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}};
    const valid=!!review&&review.sourceRevision===snapshot.revision&&review.preview.totalSegments>0&&review.preview.missingSegments===0&&review.preview.mediaBytes<=8*1024*1024*1024&&(!review.unknownInputs&&!review.preview.staleSegments||allow);
    return <>
        <Button disabled={!enabled} loading={busy} onClick={()=>void act(async()=>{const result=await previewFolderDelivery(snapshot.sessionId,episodeId);setAllow(false);setReview({...result,sourceRevision:snapshot.revision});})}>{label("delivery")}</Button>
        {!review&&error&&<Alert type="error" title={error}/>}
        <Modal open={!!review} title={label("delivery")} width={640} onCancel={()=>{if(!busy)setReview(null);}} okText={label("exportDelivery")} okButtonProps={{disabled:!enabled||!valid}} confirmLoading={busy}
            onOk={()=>void act(async()=>{if(!review||!valid)return;const blob=await exportFolderDelivery(snapshot.sessionId,episodeId,review.preview.revision,allow);const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="jianying-draft.zip";a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);setReview(null);})}>
            {review&&<div className="space-y-3"><p>{label("deliveryHint")}</p><Tag>{review.preview.availableSegments}/{review.preview.totalSegments}</Tag><Tag>{(review.preview.durationMs/1000).toFixed(2)}s</Tag><Tag>{label("subtitleCount")} {review.preview.captionCount}</Tag>
                {!!review.preview.subtitleReport?.unresolvedLines&&<Tag color="orange">{label("subtitleUnresolved")} {review.preview.subtitleReport.unresolvedLines}</Tag>}
                <div className="max-h-64 overflow-auto">{review.preview.segments.map(s=><div key={s.index} className="border-b border-border py-1">{s.index+1}. {s.title} · {s.included?(s.durationMs/1000).toFixed(2)+"s":s.reason}{s.stale&&" · "+label("oldInputs")}</div>)}</div>
                {review.preview.warnings.map(w=><p className="text-orange-500" key={w}>{w}</p>)}{(review.unknownInputs>0||review.preview.staleSegments>0)&&<Checkbox checked={allow} onChange={e=>setAllow(e.target.checked)}>{label("allowHistorical")} ({review.unknownInputs+review.preview.staleSegments})</Checkbox>}
                {review.sourceRevision!==snapshot.revision&&<Alert type="warning" title={label("externalPending")}/>}
            </div>}
            {error&&<Alert type="error" title={error}/>}
        </Modal>
    </>;
}

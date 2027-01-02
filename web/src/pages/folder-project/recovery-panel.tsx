import {useState} from "react";
import {Alert,Button,Modal,Select} from "antd";
import {useTranslation} from "react-i18next";
import {folderRecoveryHistory,folderRecoveryDiff,folderRecoveryPreview,folderRecoveryApply,type FolderRecoveryHistory,type FolderRecoveryDiff,type FolderRecoveryPlan} from "@/services/folder-project-api";

/** A damaged source must not require a successful full project open to
 * recover. Preview remains read-only; apply uses a reviewed exact plan ID. */
export function FolderRecoveryPanel({directory,error,reopen}:{directory:string;error:string;reopen:()=>Promise<unknown>}){
    const {t}=useTranslation(),label=(key:string)=>t("folderProject."+key);
    const [visible,setVisible]=useState(false),[busy,setBusy]=useState(false),[failure,setFailure]=useState("");
    const [history,setHistory]=useState<FolderRecoveryHistory|null>(null),[snapshot,setSnapshot]=useState(""),[diff,setDiff]=useState<FolderRecoveryDiff|null>(null),[plan,setPlan]=useState<FolderRecoveryPlan|null>(null),[restored,setRestored]=useState<number|null>(null);
    const act=async(work:()=>Promise<void>)=>{if(busy)return;setBusy(true);setFailure("");try{await work();}catch(e){setFailure(e instanceof Error?e.message:String(e));}finally{setBusy(false);}};
    const start=()=>{setVisible(true);setDiff(null);setPlan(null);setSnapshot("");setRestored(null);void act(async()=>setHistory(await folderRecoveryHistory(directory)));};
    const inspect=(id:string)=>{setSnapshot(id);setPlan(null);setDiff(null);setRestored(null);void act(async()=>setDiff(await folderRecoveryDiff(directory,id)));};
    const preview=(id:string)=>{setPlan(null);void act(async()=>setPlan((await folderRecoveryPreview(directory,snapshot,id)).plan));};
    const apply=()=>void act(async()=>{if(!plan||!plan.missing.length)return;const result=await folderRecoveryApply(directory,snapshot,plan);setRestored(result.restored);setPlan(null);setDiff(await folderRecoveryDiff(directory,snapshot));});
    return <div data-testid="folder-recovery" className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-amber-500/10 px-3 py-2 text-xs">
        <span className="min-w-0 truncate" title={error}>{label("recoveryUnavailable")} · {error}</span>
        <div className="flex shrink-0 gap-2"><Button size="small" onClick={()=>void act(async()=>{await reopen();})} disabled={busy}>{label("recoveryReopen")}</Button><Button size="small" onClick={start}>{label("recoveryHistory")}</Button></div>
        <Modal open={visible} title={label("recoveryHistory")} width={760} onCancel={()=>{if(!busy)setVisible(false);}} footer={<Button onClick={()=>setVisible(false)} disabled={busy}>{label("batchClose")}</Button>}>
            <p className="mb-2 text-sm text-muted-foreground">{label("recoveryHint")}</p>
            {failure&&<Alert type="error" title={failure}/>}
            {restored!==null&&<Alert type="success" title={`${label("recoveryRestored")} ${restored}`} action={<Button size="small" disabled={busy} onClick={()=>void act(async()=>{await reopen();setVisible(false);})}>{label("recoveryReopen")}</Button>}/>}
            <Select virtual={false} className="my-3 w-full" disabled={busy} value={snapshot||undefined} placeholder={label("recoverySnapshot")} onChange={inspect} options={history?.snapshots.map(s=>({value:s.id,label:`${s.createdAt} · ${s.kind} · ${s.files}`}))??[]}/>
            {history&&!history.snapshots.length&&<Alert type="warning" title={label("recoveryNoHistory")}/>}
            {diff&&<div className="space-y-2">
                {!diff.identityVerified&&<Alert type="error" title={label("recoveryIdentity")}/>}
                {diff.episodes.map(ep=><div key={ep.episodeId} className="flex items-center justify-between gap-2 rounded border p-2 text-xs"><span className="break-all">{ep.episodeId}<br/>{label("recoveryMissing")} {ep.missing}/{ep.formalPrompts} · {label("recoveryRecoverable")} {ep.recoverable??"?"} · {label("recoveryUnknown")} {ep.unknown}{ep.recoveryBlocked&&<span className="block text-amber-600">{ep.recoveryBlocked}</span>}</span><Button size="small" disabled={busy||!diff.identityVerified||!ep.recoverable} onClick={()=>preview(ep.episodeId)}>{label("previewChange")}</Button></div>)}
                <details><summary>{label("recoveryDiff")}</summary><div className="max-h-40 overflow-auto break-all text-xs">{diff.entries.filter(e=>e.status!=="unchanged").map(e=><p key={e.path}>{e.status} · {e.path}</p>)}{diff.issues.map((e,i)=><p key={i}>{e.path} · {e.message}</p>)}</div></details>
            </div>}
            {plan&&<div className="mt-3 rounded border p-3"><p>{label("recoveryRecoverable")} {plan.missing.length}</p><div className="max-h-36 overflow-auto break-all text-xs">{plan.missing.map(row=><p key={row.path}>{row.path}</p>)}</div><Button type="primary" disabled={busy||!plan.missing.length} onClick={apply}>{label("recoveryApply")} ({plan.missing.length})</Button></div>}
        </Modal>
    </div>;
}

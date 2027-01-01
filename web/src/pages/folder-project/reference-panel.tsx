import { useState } from "react";
import { Alert, Button, Select, Tag } from "antd";
import { useTranslation } from "react-i18next";
import { applyFolderReference, previewFolderReference, type FolderSnapshot, type FolderReferenceRequest, type FolderReferencePlan } from "@/services/folder-project-api";

export function FolderReferencePanel({snapshot,episodeId,sceneId,enabled,accept}:{snapshot:FolderSnapshot;episodeId:string;sceneId:string;enabled:boolean;accept:(next:FolderSnapshot)=>void}){
    const {t}=useTranslation(),label=(k:string)=>t("folderProject."+k);
    const [kind,setKind]=useState<"look"|"scene">("look"),[assetId,setAssetId]=useState(""),[lookId,setLookId]=useState("");
    const [scope,setScope]=useState<"episode"|"project">("episode"),[busy,setBusy]=useState(false),[error,setError]=useState("");
    const [review,setReview]=useState<{request:FolderReferenceRequest;plan:FolderReferencePlan;revision:string}|null>(null);
    const assets=Object.values(snapshot.assets).filter(a=>kind==="scene"?a.kind==="scene":a.kind==="character");
    const asset=assets.find(a=>a.id===assetId);
    const request:FolderReferenceRequest|null=asset?(kind==="scene"&&episodeId&&sceneId
        ?{kind,episodeId,sceneId,assetId,...(lookId?{lookId}:{})}
        :kind==="look"&&lookId?{kind,assetId,lookId,...(scope==="episode"?{episodeId}:{})}:null):null;
    const act=async(fn:()=>Promise<void>)=>{
        if(!enabled||busy)return;
        setBusy(true);setError("");try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
    };
    const clear=()=>setReview(null);
    return <section className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="folder-reference-editor">
        <h3 className="font-semibold">{label("assetChanges")}</h3>
        <Select aria-label={label("assetChangeKind")} value={kind} disabled={busy} className="w-full" options={[{value:"look",label:label("changeLook")},{value:"scene",label:label("changeScene")}]} onChange={v=>{setKind(v);setAssetId("");setLookId("");clear();}}/>
        <Select aria-label={label("assetChoice")} placeholder={label("assetChoice")} value={assetId||undefined} disabled={busy} showSearch optionFilterProp="label" className="w-full"
            options={assets.map(a=>({value:a.id,label:a.name}))} onChange={v=>{setAssetId(v);setLookId("");clear();}}/>
        <Select aria-label={label("lookChoice")} placeholder={label("lookChoice")} value={lookId||undefined} disabled={busy||!asset} className="w-full" allowClear
            options={Object.entries(asset?.looks??{}).map(([id,look])=>{const name=(look as any)?.name||id;return {value:id,label:id===asset?.defaultLook?name+" · "+label("defaultLook"):name};})} onChange={v=>{setLookId(v??"");clear();}}/>
        {kind==="look"&&<Select aria-label={label("changeScope")} value={scope} disabled={busy} className="w-full" options={[{value:"episode",label:label("episode")},{value:"project",label:label("projectScope")}]} onChange={v=>{setScope(v);clear();}}/>}
        {kind==="scene"&&<p className="text-xs text-muted-foreground">{label("sceneScope")}</p>}
        <Button disabled={!enabled||!request||busy} loading={busy} onClick={()=>void act(async()=>{
            if(!request)return;const plan=await previewFolderReference(snapshot.sessionId,request);setReview({request,plan,revision:snapshot.revision});
        })}>{label("previewChange")}</Button>
        {!enabled&&<p className="text-xs text-muted-foreground">{label("saveBeforeEdit")}</p>}
        {error&&<Alert type="error" title={error}/>}
        {review&&<div className="space-y-2 text-xs">
            <Tag>{label("affectedClips")} {review.plan.affected.length}</Tag>
            <Tag>{label("reviewPrompts")} {review.plan.affected.filter(a=>a.promptReviewRequired).length}</Tag>
            <Tag>{label("keptSelections")} {review.plan.affected.filter(a=>a.selectedMediaRetained).length}</Tag>
            {review.plan.blockers.flatMap(row=>row.issues.map((issue,i)=><Alert key={row.clipId+":"+i} type="error" title={row.clipId+" · "+issue.message}/>))}
            {review.revision!==snapshot.revision&&<Alert type="warning" title={label("externalPending")}/>}
            <Button type="primary" disabled={!enabled||!review.plan.planId||review.revision!==snapshot.revision||busy} loading={busy}
                onClick={()=>void act(async()=>{if(!review.plan.planId)return;const next=await applyFolderReference(snapshot.sessionId,review.request,review.plan.planId);accept(next);clear();})}>{label("applyChange")}</Button>
        </div>}
    </section>;
}

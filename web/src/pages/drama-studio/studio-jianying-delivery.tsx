import { useEffect, useRef, useState } from "react";
import { fetchJianyingDeliveryHistory, previewJianyingDelivery, exportJianyingIncremental,
    type JianyingDeliveryHistory, type JianyingDeliveryInput, type JianyingDeliveryPreview } from "@/services/backend-api";

const button="rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-50";
const kindLabel={added:"新增片段",removed:"移除建议",unavailable:"当前素材不可用",video_replaced:"已替换视频",unchanged:"原视频可复用"} as const;
export function saveJianyingDownload(blob:Blob,name:string){
    const url=URL.createObjectURL(blob);
    const anchor=document.createElement("a"); anchor.href=url; anchor.download=name;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1500);
}
export function StudioJianyingDelivery({episodeId,title,input,disabled,refreshKey}:{episodeId:string;title:string;input:JianyingDeliveryInput;disabled:boolean;refreshKey:string}){
    const [history,setHistory]=useState<JianyingDeliveryHistory[]>([]);
    const [baseline,setBaseline]=useState("");
    const [comparison,setComparison]=useState<JianyingDeliveryPreview|null>(null);
    const [error,setError]=useState("");
    const [status,setStatus]=useState("");
    const [loading,setLoading]=useState(false);
    const [saving,setSaving]=useState(false);
    const epoch=useRef(0);
    const scope=JSON.stringify([episodeId,input,refreshKey]);
    // A changed episode, selection/preflight revision or chosen export options
    // invalidates compare results; old responses cannot populate the new scope.
    useEffect(()=>{
        setComparison(null);setError("");setStatus("");
        const request=++epoch.current;
        return ()=>{if(epoch.current===request)++epoch.current;};
    },[scope,baseline]);
    useEffect(()=>{
        let alive=true;
        setLoading(true);setHistory([]);setBaseline("");
        fetchJianyingDeliveryHistory(episodeId).then(({deliveries})=>{
            if(!alive)return;
            const scoped=deliveries.filter(row=>row.episodeId===episodeId&&row.status==="exported");
            setHistory(scoped);setBaseline(scoped[0]?.deliveryId||"");
        }).catch(e=>{if(alive)setError(String(e?.message||e));}).finally(()=>{if(alive)setLoading(false);});
        return ()=>{alive=false;};
    },[episodeId,refreshKey]);
    async function compare(){
        if(!baseline||disabled||loading||saving)return;
        const request=++epoch.current;setSaving(true);setError("");setComparison(null);setStatus("");
        try{
            const preview=await previewJianyingDelivery(episodeId,{...input,baselineId:baseline});
            if(request!==epoch.current)return;
            if(preview.manifest.episodeId!==episodeId||!preview.revision)throw new Error("交付回执与当前分集不一致");
            setComparison(preview);
        }catch(e){if(request===epoch.current)setError(String((e as Error).message||e));}
        finally{setSaving(false);}
    }
    async function download(){
        if(!comparison||!baseline||disabled||saving)return;
        const request=++epoch.current;setSaving(true);setError("");setStatus("");
        try{
            const blob=await exportJianyingIncremental(episodeId,{...input,baselineId:baseline,deliveryRevision:comparison.revision});
            if(request!==epoch.current)return;
            saveJianyingDownload(blob,title.replace(/[^\p{L}\p{N}._-]+/gu,"_")+"-返修素材.zip");
            setStatus("已生成增量包并交给浏览器下载，剪映中的原工程未改动");
            setComparison(null);
            const {deliveries}=await fetchJianyingDeliveryHistory(episodeId);
            if(request===epoch.current)setHistory(deliveries.filter(row=>row.episodeId===episodeId&&row.status==="exported"));
        }catch(e){if(request===epoch.current){setError(String((e as Error).message||e));setComparison(null);}}
        finally{setSaving(false);}
    }
    return <section className="space-y-2 rounded-md border border-border p-2" data-studio-jianying-delivery>
        <h3 className="font-medium">返修增量交付</h3>
        <p className="text-[11px] text-muted-foreground">按已完成交付的实际视频摘要比较，只复制新增或变化素材；剪映中手动替换，原有精剪不会被修改。</p>
        {loading?<p className="text-muted-foreground">读取交付历史…</p>:history.length===0?<p className="text-muted-foreground">暂无本集正式交付记录，可先导出 ZIP 或新建剪映草稿。</p>:<>
            <label className="flex flex-wrap items-center gap-2">上次交付
                <select className="min-w-0 max-w-full rounded border border-border bg-background px-2 py-1" aria-label="上次交付" disabled={saving||disabled} value={baseline} onChange={e=>setBaseline(e.target.value)}>
                    {history.map(row=><option key={row.deliveryId} value={row.deliveryId}>{row.details?.name||({zip:"完整 ZIP",local_import:"本机草稿",incremental:"返修素材"}[row.mode])} · {new Date(row.completedAt).toLocaleString()} · {row.clips}段</option>)}
                </select>
            </label>
            <button type="button" className={button} disabled={!baseline||disabled||saving} onClick={()=>void compare()}>{saving&&!comparison?"核对中…":"查看本次变化"}</button>
            <details className="text-[11px] text-muted-foreground"><summary className="cursor-pointer">交付记录详情</summary>
                {history.filter(row=>row.deliveryId===baseline).map(row=><p key={row.deliveryId}>制作稿 r{row.productionRevision} · {row.deliveryId}</p>)}
                <p>记录仅代表服务端完成交付，不代表剪辑师已采用。</p>
            </details>
        </>}
        {comparison&&<div className="space-y-2" data-studio-jianying-difference>
            <div className="rounded-md bg-muted/40 p-2">
                <strong className="text-xs">本次要交付的变化</strong>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1"><span>视频替换 {comparison.summary.replacedClips}</span><span>新增 {comparison.summary.newClips}</span><span>仅字幕变化 {comparison.summary.subtitleOnlyClips}</span><span>未变化 {comparison.summary.unchangedClips}</span>
                    {comparison.summary.removedClips>0&&<span>移除建议 {comparison.summary.removedClips}</span>}
                    {comparison.summary.unavailableClips>0&&<span className="text-amber-600">不可用 {comparison.summary.unavailableClips}</span>}
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">实际新增文件 {comparison.summary.newVideoFiles} · {(comparison.addedMediaBytes/1024/1024).toFixed(2)} MiB</p>
            </div>
            <details open><summary className="cursor-pointer">替换及时间线清单</summary><ul className="max-h-48 overflow-y-auto pl-3 text-[11px]">
                {comparison.changes.filter(row=>row.kind!=="unchanged"||row.reordered||row.subtitleChanged||row.inputOutdated||!!row.timelineShiftMs).map(row=><li key={row.targetId} className="py-1">
                    第 {row.current?.order??row.previous?.order??"?"} 段 · {kindLabel[row.kind]}{row.subtitleChanged?" · 字幕变化":""}{row.reordered?" · 顺序变化":""}{row.inputOutdated?" · 当前输入已变":""}{row.durationDeltaMs?(" · 时长 "+(row.durationDeltaMs>0?"+":"")+(row.durationDeltaMs/1000).toFixed(3)+"s"):""}
                    {row.warnings.length>0&&<span className="block text-amber-600">{row.warnings.join("；")}</span>}
                </li>)}
            </ul></details>
            {comparison.warnings.map((warning,i)=><p key={i} className="text-[11px] text-amber-600">{warning}</p>)}
            {comparison.summary.newVideoFiles===0&&!comparison.subtitleChanged?<p className="text-muted-foreground">没有需要重复复制的视频，增量包仅含变更说明。</p>:null}
            <button type="button" className={button+" bg-foreground text-background"} disabled={saving||disabled} onClick={()=>void download()}>{saving?"交付中…":"仅导出变化素材"}</button>
        </div>}
        {error&&<p className="text-rose-500 text-[11px]" role="alert">{error}</p>}
        {status&&<p className="text-emerald-600 text-[11px]" role="status">{status}</p>}
    </section>;
}

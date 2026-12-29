import { useRef,useState } from "react";
import { App, Input } from "antd";
import { nanoid } from "nanoid";
import { backendMediaUrl, saveDirectorVisualReview, type DirectorPromptReport,type DirectorVisualDecision } from "@/services/backend-api";
export function StudioVisualReview({episodeId,clip,onSaved}:{episodeId:string;clip:DirectorPromptReport["clips"][number];onSaved:()=>void}){
    const {message}=App.useApp();
    const [note,setNote]=useState("");
    const [saving,setSaving]=useState(false);
    const pending=useRef<{operationId:string;key:string}|undefined>(undefined);
    const decisionLabel={consistent:"抽样观察一致",needs_repair:"需局部返修",uncertain:"无法确定","not_reviewed":"未审核"};
    const basis=clip.reviewBasis;
    const save=async(decision:DirectorVisualDecision)=>{
        if(!basis||!note.trim()||saving)return;
        const key=JSON.stringify([basis,decision,note.trim()]);
        if(!pending.current||pending.current.key!==key)pending.current={key,operationId:nanoid()};
        setSaving(true);
        try{
            await saveDirectorVisualReview(episodeId,{targetId:clip.targetId,basis,decision,note:note.trim(),operationId:pending.current.operationId});
            pending.current=undefined;setNote("");message.success("已保存本次人工抽样观察");onSaved();
        }catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setSaving(false);}
    };
    return <div className="mt-2 space-y-2 rounded border border-border p-2 text-xs" data-studio-visual-review>
        <p>人工抽样审核：{decisionLabel[clip.visualReview]}</p>
        {clip.visualReceipt&&<p className="break-words text-muted-foreground">{clip.visualReceipt.note}</p>}
        {basis?<details><summary className="cursor-pointer">对照当前真实参考图，并记录观察</summary>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {clip.reviewReferences?.filter(ref=>ref.verified&&ref.storageKey).map(ref=><figure key={ref.id}><a href={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} target="_blank" rel="noreferrer">
                    <img loading="lazy" className="mt-2 aspect-video w-full rounded object-contain" src={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} alt={ref.label}/></a><figcaption>图 {ref.ordinal} · {ref.label}</figcaption></figure>)}
            </div>
            <p className="my-2 text-muted-foreground">检查上方抽样后填写人物、服装或画面问题。仅保存本次人工观察，不自动确认成片、改稿或生成。</p>
            <Input.TextArea rows={2} value={note} maxLength={2000} onChange={e=>setNote(e.target.value)} placeholder="描述实际观察依据与问题" />
            <div className="mt-2 flex flex-wrap gap-2">{(["consistent","needs_repair","uncertain"] as const).map(decision=><button key={decision} type="button" className="rounded border border-border px-2 py-1 disabled:opacity-50" disabled={saving||!note.trim()} onClick={()=>void save(decision)}>{decisionLabel[decision]}</button>)}</div>
        </details>:<p className="text-muted-foreground">当前选片或参考图未取得可绑定的归档证据，暂不能记录一致性判断。</p>}
    </div>;
}

import { useRef,useState } from "react";
import { App, Input, Popconfirm } from "antd";
import {useConfigStore} from "@/stores/use-config-store";
import { nanoid } from "nanoid";
import { backendMediaUrl, saveDirectorVisualReview, inspectDirectorVideo, repairDirectorVisualSegment, type DirectorPromptReport,type DirectorVisualDecision } from "@/services/backend-api";
export function StudioVisualReview({episodeId,dramaId,clip,onSaved,onRepairQueued}:{episodeId:string;dramaId?:string|null;clip:DirectorPromptReport["clips"][number];onSaved:()=>void;onRepairQueued?:()=>void}){
    const {message}=App.useApp();
    const [note,setNote]=useState("");
    const [saving,setSaving]=useState(false);
    const [inspecting,setInspecting]=useState(false);
    const [repairing,setRepairing]=useState(false);
    const model=useConfigStore(state=>state.config.textModel);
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
    const inspect=async()=>{
        if(!basis||!model||inspecting)return;
        setInspecting(true);
        try{await inspectDirectorVideo(episodeId,{targetId:clip.targetId,basis,model});message.success("已取得模型抽样观察");onSaved();}
        catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setInspecting(false);}
    };
    const repair=async()=>{
        if(!dramaId||!basis||clip.visualReview!=="needs_repair"||repairing)return;
        setRepairing(true);
        try{const result=await repairDirectorVisualSegment(dramaId,episodeId,clip.targetId,basis);message.success(!result.replayed&&result.created?"已登记本段返修":"已存在对应执行请求");onRepairQueued?.();}
        catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setRepairing(false);}
    };
    return <div className="mt-2 space-y-2 rounded border border-border p-2 text-xs" data-studio-visual-review>
        <p>人工抽样审核：{decisionLabel[clip.visualReview]}</p>
        {clip.visualReceipt&&<p className="break-words text-muted-foreground">{clip.visualReceipt.note}</p>}
        {basis&&dramaId&&clip.visualReview==="needs_repair"&&<Popconfirm title="仅按当前保存输入重新生成这一段？" description="这会提交对应段的新生成请求，可能消耗额度。保留历史选片，不解除整剧暂停，不修改提示词。" okText="确认返修本段" onConfirm={()=>void repair()}>
            <button type="button" disabled={repairing} className="rounded border border-border px-2 py-1 disabled:opacity-50">{repairing?"正在登记…":"返修本段"}</button>
        </Popconfirm>}
        {basis?<details><summary className="cursor-pointer">对照当前真实参考图，并记录观察</summary>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {clip.reviewReferences?.filter(ref=>ref.verified&&ref.storageKey).map(ref=><figure key={ref.id}><a href={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} target="_blank" rel="noreferrer">
                    <img loading="lazy" className="mt-2 aspect-video w-full rounded object-contain" src={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} alt={ref.label}/></a><figcaption>图 {ref.ordinal} · {ref.label}</figcaption></figure>)}
            </div>
            <p className="my-2 text-muted-foreground">检查上方抽样后填写人物、服装或画面问题。仅保存本次人工观察，不自动确认成片、改稿或生成。</p>
            {clip.modelObservation&&<div className="rounded border border-border p-2 space-y-1">
                <p>模型抽样观察 · {clip.modelObservation.model} · {({consistent_in_samples:"抽样未见明显冲突",possible_mismatch:"可能不一致",uncertain:"无法确定"} as Record<string,string>)[clip.modelObservation.observation.verdict]||"未知"}</p>
                {clip.modelObservation.observation.observations.map((item,i)=><p key={i}>抽样 {item.sampleIndex+1} · {item.referenceIndex==null?"无指定图":`图 ${item.referenceIndex}`}：{item.note}</p>)}
                {clip.modelObservation.observation.limitations.map((item,i)=><p key={i} className="text-muted-foreground">{item}</p>)}
            </div>}
            {!clip.modelObservation&&<Popconfirm title="调用当前视觉文本模型分析本段？" description={`将本段参考图与抽样帧发送给当前模型 ${model||"未选择"}，可能使用模型额度；不会生成或修改视频。`} onConfirm={()=>void inspect()}>
                <button type="button" disabled={!model||inspecting} className="rounded border border-border px-2 py-1 disabled:opacity-50">{inspecting?"视觉分析中…":"视觉模型抽样分析"}</button>
            </Popconfirm>}

            <Input.TextArea rows={2} value={note} maxLength={2000} onChange={e=>setNote(e.target.value)} placeholder="描述实际观察依据与问题" />
            <div className="mt-2 flex flex-wrap gap-2">{(["consistent","needs_repair","uncertain"] as const).map(decision=><button key={decision} type="button" className="rounded border border-border px-2 py-1 disabled:opacity-50" disabled={saving||!note.trim()} onClick={()=>void save(decision)}>{decisionLabel[decision]}</button>)}</div>
        </details>:<p className="text-muted-foreground">当前选片或参考图未取得可绑定的归档证据，暂不能记录一致性判断。</p>}
    </div>;
}

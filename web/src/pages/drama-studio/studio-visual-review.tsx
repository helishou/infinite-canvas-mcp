import { useRef,useState } from "react";
import { App, Input, Modal, Popconfirm } from "antd";
import {useConfigStore} from "@/stores/use-config-store";
import { nanoid } from "nanoid";
import { backendMediaUrl, backendVideoPosterUrl, fetchStudioSubmissionReceipt, saveDirectorVisualReview, inspectDirectorVideo, repairDirectorVisualSegment, fetchDirectorVisualRepairDraft, saveDirectorVisualRepairEdit, type DirectorPromptReport,type DirectorVisualDecision,type DirectorReviewImage, type StudioSubmissionReceipt } from "@/services/backend-api";
import { StudioSubmissionDetail } from "./studio-submission-detail";
import { useQuery } from "@tanstack/react-query";
const purposeText:Record<string,string>={identity:"身份/面容",body:"体型",clothing:"服装",wardrobe:"服装",environment:"环境",scene:"场景",motion:"动作",composition:"构图",prop:"道具",expression:"表情",
    character_identity:"身份参考",character_turnaround:"形体参考",motion_reference:"动作参考",blocking:"构图参考",keyframe:"关键帧",storyboard:"分镜图",style:"风格",palette:"色彩"};
const comparisonText={same:"相同",different:"不同",unavailable:"无法核实"};
function ReviewImages({images}:{images:DirectorReviewImage[]}){
    return <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{images.map((ref,i)=><figure key={i} className="min-w-0">
        {ref.verified&&ref.storageKey?<a href={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} target="_blank" rel="noreferrer">
            <img loading="lazy" className="mt-2 aspect-video w-full rounded object-contain" src={backendMediaUrl(ref.storageKey)+`&reviewSha256=${ref.verified}`} alt={ref.label}/></a>
            :<div className="mt-2 flex aspect-video items-center justify-center rounded border border-border text-muted-foreground">原图未核实</div>}
        <figcaption className="break-words">图 {ref.ordinal} · {ref.label}</figcaption>
        <p className="text-muted-foreground">{ref.usage==="continuity_reference"?"上一段尾帧":ref.usage==="first_frame"?"首帧":ref.usage==="last_frame"?"尾帧":""}
            {ref.purpose?.length?ref.purpose.map(p=>purposeText[p]||p).join("、"):purposeText[ref.role]||ref.role}</p>
    </figure>)}</div>;
}
export function StudioVisualReview({episodeId,dramaId,clip,onSaved,onEditSaved,onRepairQueued,onLocateSample}:{episodeId:string;dramaId?:string|null;clip:DirectorPromptReport["clips"][number];onSaved:()=>void;onEditSaved?:()=>void;onRepairQueued?:()=>void;onLocateSample?:(milliseconds:number)=>void}){
    const {message}=App.useApp();
    const [note,setNote]=useState("");
    const [saving,setSaving]=useState(false);
    const [inspecting,setInspecting]=useState(false);
    const [repairing,setRepairing]=useState(false);
    const [loadingDraft,setLoadingDraft]=useState(false);
    const [editing,setEditing]=useState<{basis:string;original:string;prompt:string}|null>(null);
    const [savingEdit,setSavingEdit]=useState(false);
    const [savedEdit,setSavedEdit]=useState(false);
    const editPending=useRef<{operationId:string;key:string}|undefined>(undefined);
    const model=useConfigStore(state=>state.config.textModel);
    const pending=useRef<{operationId:string;key:string}|undefined>(undefined);
    const decisionLabel={consistent:"抽样观察一致",needs_repair:"需局部返修",uncertain:"无法确定","not_reviewed":"未审核"};
    const basis=clip.reviewBasis;
    const mediaOnly=clip.reviewScope?.level==="media_only";
    const video=clip.selectedVideo;
    const [compareOpen,setCompareOpen]=useState(false);
    const comparison=useQuery({queryKey:["studio-visual-submission-review",episodeId,clip.targetId,basis,video?.storageKey,video?.sha256,video?.generationLogId,video?.selectedGenerationLogId,video?.reviewSelectionId],enabled:compareOpen&&!!video,refetchOnWindowFocus:false,retry:false,
        queryFn:({signal})=>fetchStudioSubmissionReceipt(episodeId,clip.targetId,signal)});
    const raw=comparison.data;
    const receipt:StudioSubmissionReceipt|null=raw&&raw.targetId===clip.targetId&&(!video||raw.storageKey===video.storageKey&&((raw.selectedGenerationLogId!==undefined?raw.selectedGenerationLogId:raw.generationLogId)||"")===((video.selectedGenerationLogId!==undefined?video.selectedGenerationLogId:video.generationLogId)||"")&&(!raw.sha256||raw.sha256===video.sha256))?raw:null;
    const compareError=comparison.error?.message||(raw&&!receipt?"所读原任务已不对应此选片，请刷新质量证据。":"");
    const submission=clip.selectedVideo?.submissionEvidence;
    const save=async(decision:DirectorVisualDecision)=>{
        if(!basis||!note.trim()||saving||mediaOnly&&decision==="consistent")return;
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
    const openRepairEdit=async()=>{
        if(!basis||clip.visualReview!=="needs_repair"||loadingDraft||savedEdit)return;
        setLoadingDraft(true);
        try{
            const draft=await fetchDirectorVisualRepairDraft(episodeId,clip.targetId,basis);
            setEditing({basis:draft.basis,original:draft.prompt,prompt:draft.prompt});
        }catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setLoadingDraft(false);}
    };
    const saveRepairEdit=async()=>{
        if(!editing||savingEdit||editing.prompt.trim()===editing.original.trim()||!editing.prompt.trim())return;
        const key=JSON.stringify([editing.basis,editing.prompt.trim()]);
        if(!editPending.current||editPending.current.key!==key)editPending.current={key,operationId:nanoid()};
        setSavingEdit(true);
        try{
            await saveDirectorVisualRepairEdit(episodeId,{targetId:clip.targetId,basis:editing.basis,prompt:editing.prompt.trim(),operationId:editPending.current.operationId});
            setEditing(null);setSavedEdit(true);editPending.current=undefined;message.success("已保存返修提示词，尚未生成");onSaved();onEditSaved?.();
        }catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setSavingEdit(false);}
    };
    const repair=async()=>{
        const repairBasis=clip.repairEdit?.reviewBasis||basis;
        if(!dramaId||!repairBasis||(!clip.repairEdit&&clip.visualReview!=="needs_repair")||repairing||savedEdit&&!clip.repairEdit)return;
        setRepairing(true);
        try{const result=await repairDirectorVisualSegment(dramaId,episodeId,clip.targetId,repairBasis,clip.repairEdit?.operationId);message.success(!result.replayed&&result.created?"已登记本段返修":"已存在对应执行请求");onRepairQueued?.();}
        catch(error){message.error(error instanceof Error?error.message:String(error));}
        finally{setRepairing(false);}
    };
    return <div className="mt-2 space-y-2 rounded border border-border p-2 text-xs" data-studio-visual-review>
        {clip.reviewScope&&<p className="text-muted-foreground">{clip.reviewScope.level==="current_references"?"可对照当前已核实参考":mediaOnly?"仅有本段视频抽样依据，无法核实人物/服装等参考一致性":"缺少可绑定抽样证据"}{clip.reviewScope.reason?" · "+clip.reviewScope.reason:""}</p>}
        <StudioVisualSamples clip={clip} onLocateSample={onLocateSample}/>
        {video&&<button type="button" onClick={()=>setCompareOpen(true)} className="rounded border border-border px-2 py-1">对照当前正文 / 原任务正文</button>}
        <StudioSubmissionDetail open={compareOpen} onClose={()=>setCompareOpen(false)} loading={comparison.isFetching}
            error={compareError} preview={null} receipt={comparison.isFetching?null:receipt} onCopy={()=>{}} />
        <p>人工抽样审核：{decisionLabel[clip.visualReview]}</p>
        {clip.visualReceipt&&<p className="break-words text-muted-foreground">{clip.visualReceipt.note}</p>}
        {clip.repairEdit&&<p className="text-muted-foreground">已保存定向返修 · {clip.repairEdit.note}（原选片已保留）</p>}
        {savedEdit&&!clip.repairEdit&&<p className="text-muted-foreground">已保存，正在刷新返修依据…</p>}
        {basis&&clip.visualReview==="needs_repair"&&!clip.repairEdit&&!savedEdit&&<button type="button" disabled={loadingDraft||savingEdit} className="mr-2 rounded border border-border px-2 py-1 disabled:opacity-50" onClick={()=>void openRepairEdit()}>{loadingDraft?"正在读取…":"修改返修提示词"}</button>}
        {dramaId&&((basis&&clip.visualReview==="needs_repair"&&!savedEdit)||clip.repairEdit)&&<Popconfirm title={clip.repairEdit?"按已保存的返修提示词生成本段？":"仅按当前保存输入重新生成这一段？"} description="这会提交对应段的新生成请求，可能消耗额度。保留历史选片，不解除整剧暂停，不修改提示词。" okText="确认返修本段" onConfirm={()=>void repair()}>
            <button type="button" disabled={repairing} className="rounded border border-border px-2 py-1 disabled:opacity-50">{repairing?"正在登记…":clip.repairEdit?"生成已修订段":"返修本段"}</button>
        </Popconfirm>}
        <Modal title="修订本段视觉提示词" open={!!editing} onCancel={()=>{if(!savingEdit)setEditing(null);}} onOk={()=>void saveRepairEdit()} okText="仅保存返修提示词" cancelText="取消" confirmLoading={savingEdit} okButtonProps={{disabled:!editing?.prompt.trim()||editing.prompt.trim()===editing.original.trim()}} width={760}>
            <p className="mb-2 text-sm text-muted-foreground">围绕已经记录的视觉问题修改本段正文，原分镜、对白、历史视频继续保留。保存不会发起生成。</p>
            <Input.TextArea aria-label="返修提示词" rows={12} maxLength={100000} value={editing?.prompt||""} disabled={savingEdit} onChange={e=>setEditing(current=>current?{...current,prompt:e.target.value}:null)} />
        </Modal>
        {clip.selectedVideo&&<details className="rounded border border-border p-2" data-studio-original-reference-evidence>
            <summary className="cursor-pointer">当前选片的原始参考图记录</summary>
            {submission?<><p className="my-1 text-muted-foreground">{submission.basis==="recorded_submission"?"当时已记录的提交图序（不等于引擎最终使用证明）":"旧日志参考记录，无法证明提交图序"}</p>
                <p>原始正文与当前：{comparisonText[submission.authoredPromptComparison]} · 记录图序与当前：{comparisonText[submission.orderedImageComparison]}</p>
                {submission.orderedImageComparison==="different"&&<p className="text-amber-600 dark:text-amber-300">图序可能包含尾帧、合成分镜或后续换图；有差异不代表生成错误。</p>}
                {submission.images.length?<ReviewImages images={submission.images}/>:<p className="text-muted-foreground">没有已记录参考图</p>}</>:<p className="text-muted-foreground">缺少可确认的原始提交回执。</p>}
        </details>}
        {basis?<details><summary className="cursor-pointer">{mediaOnly?"查看抽样画面并记录问题":"对照当前真实参考图，并记录观察"}</summary>
            <ReviewImages images={clip.reviewReferences||[]}/>
            <p className="my-2 text-muted-foreground">{mediaOnly?"本次只有抽样画面证据，可以记录问题或注明不确定；不能确认角色/参考图一致。":"下方观察对照当前创作目标；如原始输入不同，请先核对上面的原始记录。"}仅保存人工抽样观察，不自动确认成片、改稿或生成。</p>
            {clip.modelObservation&&<div className="rounded border border-border p-2 space-y-1">
                <p>模型抽样观察 · {clip.modelObservation.model} · {({consistent_in_samples:"抽样未见明显冲突",possible_mismatch:"可能不一致",uncertain:"无法确定"} as Record<string,string>)[clip.modelObservation.observation.verdict]||"未知"}</p>
                {clip.modelObservation.observation.observations.map((item,i)=>{
                    const ms=clip.modelObservation?.sampleTimesMs?.[item.sampleIndex];
                    const reference=clip.modelObservation?.referenceEvidence?.find(e=>e.referenceIndex===item.referenceIndex);
                    return <div key={i}>
                        <p>抽样 {item.sampleIndex+1}{ms==null?"":` · 请求位置 ${(ms/1000).toFixed(2)}s`} · {item.referenceIndex==null?"无指定图":`图 ${item.referenceIndex}`}{reference?`（${reference.source==="historical"?"原任务":reference.source==="current"?"当前":"原任务及当前"}）`:""}：{item.note}</p>
                        {ms!=null&&onLocateSample&&<button type="button" className="underline underline-offset-2" onClick={()=>onLocateSample(ms)}>定位本段时间点</button>}
                    </div>;
                })}
                {clip.modelObservation.observation.limitations.map((item,i)=><p key={i} className="text-muted-foreground">{item}</p>)}
            </div>}
            {!clip.modelObservation&&<Popconfirm title="调用当前视觉文本模型分析本段？" description={`将本段参考图与抽样帧发送给当前模型 ${model||"未选择"}，可能使用模型额度；不会生成或修改视频。`} onConfirm={()=>void inspect()}>
                <button type="button" disabled={!model||inspecting} className="rounded border border-border px-2 py-1 disabled:opacity-50">{inspecting?"视觉分析中…":"视觉模型抽样分析"}</button>
            </Popconfirm>}

            <Input.TextArea rows={2} value={note} maxLength={2000} onChange={e=>setNote(e.target.value)} placeholder="描述实际观察依据与问题" />
            <div className="mt-2 flex flex-wrap gap-2">{(["consistent","needs_repair","uncertain"] as const).map(decision=><button key={decision} type="button" className="rounded border border-border px-2 py-1 disabled:opacity-50" disabled={saving||!note.trim()||mediaOnly&&decision==="consistent"} onClick={()=>void save(decision)}>{decisionLabel[decision]}</button>)}</div>
        </details>:<p className="text-muted-foreground">当前选片或参考图未取得可绑定的归档证据，暂不能记录一致性判断。</p>}
    </div>;
}

/** Shared archived-video sampling surface for shot and final review. The displayed times are requests, not proof of a full-frame review. */
function StudioVisualSamples({clip,onLocateSample}:{clip:DirectorPromptReport["clips"][number];onLocateSample?:(milliseconds:number)=>void}){
    const video=clip.selectedVideo;
    const [open,setOpen]=useState(false);
    if(!video?.sha256||!video.sampleTimesMs.length)return null;
    const media=video.sha256;
    return <details className="rounded border border-border p-2" onToggle={e=>setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer">查看实际归档视频抽样 · {video.sampleTimesMs.length} 帧</summary>
        <p className="mt-1 text-muted-foreground">按媒体首尾及正式镜头附近请求取样，不能代替逐帧审核。{video.submitted?.model?` · ${video.submitted.model}`:""}</p>
        {open&&<div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {video.sampleTimesMs.map(ms=><figure key={ms}>
                <img loading="lazy" className="aspect-video w-full rounded bg-black object-contain" alt={`请求时间 ${(ms/1000).toFixed(2)} 秒预览`}
                    src={backendVideoPosterUrl(video.storageKey,ms/1000)+`&reviewSha256=${media}`} />
                <figcaption className="text-muted-foreground">{onLocateSample?<button type="button" className="underline" onClick={()=>onLocateSample(ms)}>{(ms/1000).toFixed(2)}s · 定位</button>:`${(ms/1000).toFixed(2)}s`}</figcaption>
            </figure>)}
        </div>}
    </details>;
}

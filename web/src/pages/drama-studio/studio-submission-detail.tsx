import { Modal } from "antd";
import { backendMediaUrl, type StudioSubmissionPreview, type StudioSubmissionReceipt, type StudioSubmissionReference } from "@/services/backend-api";

function ReferenceList({references}:{references:StudioSubmissionReference[]}) {
    return <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-studio-submission-references>
        {references.map((ref,i)=><div key={i} className="min-w-0 rounded-md border border-border p-2 text-xs">
            {ref.storageKey&&ref.materialized&&ref.mediaType==="image"?ref.verified===false?<div className="py-3 text-muted-foreground">历史图片未核实，不能用当前文件代替</div>:
                <a href={backendMediaUrl(ref.storageKey)+(ref.verified&&ref.sha256?`&reviewSha256=${ref.sha256}`:"")} target="_blank" rel="noreferrer"><img className="aspect-video w-full rounded object-contain bg-black/10" src={backendMediaUrl(ref.storageKey)+(ref.verified&&ref.sha256?`&reviewSha256=${ref.sha256}`:"")} alt={ref.label}/></a>
                :ref.storageKey&&ref.materialized?<a className="block py-3 underline" href={backendMediaUrl(ref.storageKey)} target="_blank" rel="noreferrer">查看{ref.mediaType==="audio"?"音频":ref.mediaType==="video"?"视频":"素材"}</a>:<div className="py-3 text-muted-foreground">提交时生成 / 暂无归档</div>}
            <p className="mt-1 break-words">{ref.mediaType==="image"?"图":ref.mediaType==="audio"?"音频":ref.mediaType==="video"?"视频":"素材"} {ref.ordinal} · {ref.label}</p>
            <p className="text-muted-foreground break-words">{ref.role||""}{ref.sha256?" · "+ref.sha256.slice(0,12):""}</p>
        </div>)}
    </div>;
}
function Prompt({label,content}:{label:string;content?:string|null}) {
    return <details open className="rounded border border-border p-2"><summary className="cursor-pointer text-xs font-medium">{label}</summary>
        <pre className="mt-2 max-h-[40vh] overflow-auto whitespace-pre-wrap break-words text-xs">{content??"历史记录未保存"}</pre></details>;
}
export function StudioSubmissionDetail({open,onClose,loading,error,preview,receipt,onCopy}:{open:boolean;onClose:()=>void;loading:boolean;error:string;preview:StudioSubmissionPreview|null;receipt:StudioSubmissionReceipt|null;onCopy:()=>void}) {
    const p=preview?.submissionPreview;
    return <Modal open={open} onCancel={onClose} footer={null} centered width={780} title="提交内容预览 / 原任务记录">
        <div className="max-h-[72vh] space-y-3 overflow-y-auto pr-1" data-studio-submission-detail>
            {loading&&<p className="text-xs text-muted-foreground">读取当前输入与原任务记录…</p>}
            {error&&<p role="alert" className="text-xs text-red-600">{error}</p>}
            {preview&&p&&<>
                <div className="flex items-center justify-between"><strong className="text-sm">下次提交 · 预览</strong><button type="button" className="rounded border border-border px-2 py-1 text-xs" onClick={onCopy}>复制提交全文</button></div>
                <p className="text-xs text-muted-foreground">{p.model||"模型未选定"} · {p.taskMode} · {p.duration} 秒 · {p.width&&p.height?`${p.width} × ${p.height}`:p.resolution||"执行时核验尺寸"}。工作流与引擎以实际接单回执为准。</p>
                {p.requiresMaterialization&&<p className="text-xs text-amber-600">包含执行时物化的参考素材，当前没有真实提交文件。</p>}
                <ReferenceList references={p.referenceInputs}/>
                <Prompt label="原始编辑正文" content={preview.authoredPrompt}/><Prompt label="预计提交正文" content={preview.compiledPrompt}/>
            </>}
            {receipt&&<><hr className="border-border"/><strong className="text-sm">当前选片 · 原始任务</strong>
                {receipt.takeLineage&&<p className="text-xs text-muted-foreground">{receipt.takeLineage.kind==="audio_repair"?"修音派生":"人工剪辑派生"} · {receipt.takeLineage.sourceArchiveVerified?"源归档已核实":"源归档未核实"}</p>}
                {receipt.currentPrompt!==undefined&&<Prompt label="当前正式正文" content={receipt.currentPrompt}/>}
                {receipt.basis==="unavailable"?<p className="text-xs text-muted-foreground">{receipt.reason}</p>:<>
                    <p className="text-xs break-words">{receipt.model||"模型未记录"} · {receipt.route?.workflowName||receipt.workflow||"工作流未记录"} · {receipt.route?.engine||"引擎未记录"}</p>
                    <p className="text-xs text-muted-foreground">{receipt.parameters?.width != null&&receipt.parameters?.height != null?String(receipt.parameters.width)+" × "+String(receipt.parameters.height):String(receipt.parameters?.resolution??"尺寸未记录")} · {receipt.parameters?.duration!=null?String(receipt.parameters.duration)+" 秒":"时长未记录"}</p>
                    <p className="text-xs text-muted-foreground break-all">任务 {receipt.taskId||"未记录"} · 回执 {receipt.generationLogId}</p>
                    <p className="text-xs text-muted-foreground">{receipt.basis==="recorded_submission"?"已记录编译与归档输入；引擎最终映射仅在存在接单回执时展示。":"历史日志，无法证明引擎实收内容。"}</p>
                    <ReferenceList references={receipt.referenceInputs||[]}/>
                    <Prompt label="当时编辑正文" content={receipt.authoredPrompt}/><Prompt label="当时提交正文" content={receipt.compiledPrompt}/>
                    {receipt.providerPrompt&&<Prompt label="引擎实收正文（已记录）" content={receipt.providerPrompt}/>}
                </>}
            </>}
        </div>
    </Modal>;
}

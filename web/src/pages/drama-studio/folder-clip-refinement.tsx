import {useEffect,useRef,useState} from "react";
import {Button,Checkbox,Modal} from "antd";
import {useWorkbenchCanvas} from "@/lib/canvas/canvas-host";
import {backendMediaUrl} from "@/services/backend-api";
import {adoptClipRefinement,clipRefinementCandidates,openClipRefinement,previewClipAuthoring,applyClipAuthoring,type ClipAuthorField,type ClipAuthorReview,type ClipAuthorRequest,type ClipRefinementWorkspace,type ClipRefinementCandidate} from "@/services/folder-project-api";
import {useStudioProjectSource} from "./studio-project-source";

export function FolderClipRefinement({episodeId,clipId,disabled,onAdopted,onReviewOpenChange}:{episodeId:string;clipId:string;disabled:boolean;onAdopted:()=>void;onReviewOpenChange:(open:boolean)=>void}){
    const {folder}=useStudioProjectSource(),host=useWorkbenchCanvas();
    const session=folder.snapshot?.sessionId;
    const [workspace,setWorkspace]=useState<ClipRefinementWorkspace>(),[candidates,setCandidates]=useState<ClipRefinementCandidate[]>([]);
    const [visible,setVisible]=useState(false),[error,setError]=useState(""),[busy,setBusy]=useState(false);
    const [review,setReview]=useState<{candidate:ClipRefinementCandidate;operationId:string;inputHash:string;selectionVersion:string}>();
    const [authorCandidate,setAuthorCandidate]=useState<ClipRefinementCandidate>(),[fields,setFields]=useState<ClipAuthorField[]>([]),[includeVideo,setIncludeVideo]=useState(false);
    const [authorReview,setAuthorReview]=useState<{request:ClipAuthorRequest;review:ClipAuthorReview;operationId:string}>();
    const opened=useRef(false),mounted=useRef(true),inFlight=useRef(false);
    useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
    const act=async(fn:()=>Promise<void>)=>{if(inFlight.current)return;inFlight.current=true;setBusy(true);setError("");
        try{await fn();}catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
        finally{inFlight.current=false;if(mounted.current)setBusy(false);}};
    const showReview=(open:boolean)=>{setVisible(open);onReviewOpenChange(open);};
    const refresh=async(w:ClipRefinementWorkspace)=>{
        if(!session)return;
        const {candidates:rows,...next}=await clipRefinementCandidates(session,{episodeId,clipId,workspaceId:w.workspaceId});
        if(mounted.current){setWorkspace(next);setCandidates(rows);setReview(undefined);setAuthorCandidate(undefined);setAuthorReview(undefined);showReview(true);}
    };
    const open=()=>void act(async()=>{
        if(!session||!host)return;
        const next=await openClipRefinement(session,{episodeId,clipId});
        if(!mounted.current)return;
        setWorkspace(next);setReview(undefined);setAuthorCandidate(undefined);setAuthorReview(undefined);showReview(false);opened.current=true;
        host.openCanvas({projectId:next.workspaceId,nodeId:next.nodeId,segmentId:next.segmentId});
    });
    useEffect(()=>{
        if(!host?.visible&&!busy&&opened.current&&workspace){opened.current=false;void act(()=>refresh(workspace));}
    },[host?.visible,workspace,busy]);
    const adopt=()=>void act(async()=>{
        if(!session||!workspace||!review)return;
        const r=await adoptClipRefinement(session,{episodeId,clipId,workspaceId:workspace.workspaceId,candidateId:review.candidate.id,
            expectedInputHash:review.inputHash,expectedSelectionVersion:review.selectionVersion,operationId:review.operationId});
        if(!mounted.current)return;
        folder.acceptSnapshot(r.snapshot);setReview(undefined);onAdopted();await refresh(workspace);
    });
    const previewAuthor=()=>void act(async()=>{
        if(!session||!workspace||!authorCandidate||!fields.length)return;
        const request={episodeId,clipId,workspaceId:workspace.workspaceId,candidateId:authorCandidate.id,fields,includeVideo};
        const result=await previewClipAuthoring(session,request);
        if(mounted.current)setAuthorReview({request,review:result,operationId:crypto.randomUUID()});
    });
    const applyAuthor=()=>void act(async()=>{
        if(!session||!workspace||!authorReview)return;
        const {request,review,operationId}=authorReview;
        const result=await applyClipAuthoring(session,{...request,planId:review.planId,expectedInputHash:review.expectedInputHash,expectedSelectionVersion:review.expectedSelectionVersion,operationId});
        if(!mounted.current)return;
        folder.acceptSnapshot(result.snapshot);onAdopted();await refresh(workspace);
    });
    const renderInput=(input:ClipAuthorReview["before"])=> <>
        <p>模型：{input.model||"沿用默认"}</p><p>尺寸：{input.size??"沿用默认"}</p>
        <p>参考图：{input.references?.length??0} 张</p>
        {input.references?.map((r,i)=><p key={i} title={r.sha256}>图{i+1} · {r.id??r.role??"参考图"}</p>)}
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap">{input.prompt??"无正文证据"}</pre>
    </>;
    const labels:Record<ClipAuthorField,string>={prompt:"正文",references:"已登记参考图及顺序",model:"视频模型",size:"实际生成尺寸"};
    return <>
        <Button size="small" disabled={disabled||!session||!host||busy} onClick={open}>精修镜头</Button>
        {workspace&&<Button size="small" disabled={disabled||busy} onClick={()=>void act(()=>refresh(workspace))}>精修候选</Button>}
        {error&&!visible&&<span role="alert" className="text-xs text-destructive">{error}</span>}
        <Modal open={visible} title="片段精修候选" width={760} maskClosable={false} onCancel={()=>{if(!inFlight.current)showReview(false);}} footer={<Button disabled={busy} onClick={()=>showReview(false)}>关闭</Button>}>
            <p className="text-sm text-muted-foreground">实验画布独立保存。可只采用视频，也可逐项选择正文、已登记参考图和顺序、视频模型和尺寸。未选字段保持原样。</p>
            {workspace&&workspace.seedHash!==workspace.inputHash&&<p className="text-orange-500">正式输入与实验开始时已不同，请确认候选仍然适用。</p>}
            {error&&<p role="alert" className="text-destructive">{error}</p>}
            {!candidates.length&&<p>暂无已核验的成功候选视频</p>}
            {candidates.map(c=><article key={c.id} className="my-2 rounded border border-border p-2">
                <video controls preload="metadata" className="w-full max-h-52" src={backendMediaUrl(c.storageKey)}/>
                <p>{c.model} · {c.durationMs?c.durationMs/1000+"s":"时长待核验"}</p>
                <details><summary>实际提交提示词</summary><pre className="whitespace-pre-wrap">{c.prompt??"无证据"}</pre></details>
                <Button disabled={disabled||busy} onClick={()=>workspace&&setReview({candidate:c,operationId:crypto.randomUUID(),inputHash:workspace.inputHash,selectionVersion:workspace.selectionVersion})}>仅采用此视频</Button>
                <Button disabled={disabled||busy} onClick={()=>{setAuthorCandidate(c);setReview(undefined);setAuthorReview(undefined);setFields([]);setIncludeVideo(false);}}>选择性采纳</Button>
            </article>)}
            {authorCandidate&&<div className="mt-3 space-y-2 rounded border border-border p-3">
                <p>选择正式工程中要更新的内容</p>
                <Checkbox.Group options={(Object.keys(labels) as ClipAuthorField[]).map(value=>({value,label:labels[value]}))}
                    value={fields} disabled={busy} onChange={values=>{setFields(values as ClipAuthorField[]);setAuthorReview(undefined);}}/>
                <Checkbox checked={includeVideo} disabled={busy} onChange={e=>{setIncludeVideo(e.target.checked);setAuthorReview(undefined);}}>同时采用该视频</Checkbox>
                <div><Button disabled={disabled||busy||!fields.length} onClick={previewAuthor}>预览差异</Button></div>
                {authorReview&&<><div className="grid grid-cols-2 gap-2 text-xs">
                    <div><strong>当前正式</strong>{renderInput(authorReview.review.before)}</div>
                    <div><strong>采纳后</strong>{renderInput(authorReview.review.after)}</div>
                </div><Button type="primary" disabled={disabled||busy} loading={busy} onClick={applyAuthor}>确认选择性采纳</Button></>}
                <Button disabled={busy} onClick={()=>{setAuthorCandidate(undefined);setAuthorReview(undefined);}}>取消</Button>
            </div>}
            {review&&<div className="mt-2 border border-border p-2">
                <p>确认采用此候选？将保留当前视频的历史版本，不修改正式创作稿。</p>
                <Button disabled={disabled||busy} type="primary" loading={busy} onClick={adopt}>确认采用</Button>
                <Button disabled={busy} onClick={()=>setReview(undefined)}>取消</Button>
            </div>}
        </Modal>
    </>;
}

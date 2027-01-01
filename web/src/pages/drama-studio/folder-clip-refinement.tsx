import {useEffect,useRef,useState} from "react";
import {Button,Modal} from "antd";
import {useWorkbenchCanvas} from "@/lib/canvas/canvas-host";
import {backendMediaUrl} from "@/services/backend-api";
import {adoptClipRefinement,clipRefinementCandidates,openClipRefinement,type ClipRefinementWorkspace,type ClipRefinementCandidate} from "@/services/folder-project-api";
import {useStudioProjectSource} from "./studio-project-source";

export function FolderClipRefinement({episodeId,clipId,disabled,onAdopted}:{episodeId:string;clipId:string;disabled:boolean;onAdopted:()=>void}){
    const {folder}=useStudioProjectSource(),host=useWorkbenchCanvas();
    const session=folder.snapshot?.sessionId;
    const [workspace,setWorkspace]=useState<ClipRefinementWorkspace>(),[candidates,setCandidates]=useState<ClipRefinementCandidate[]>([]);
    const [visible,setVisible]=useState(false),[error,setError]=useState(""),[busy,setBusy]=useState(false);
    const [review,setReview]=useState<{candidate:ClipRefinementCandidate;operationId:string;inputHash:string;selectionVersion:string}>();
    const opened=useRef(false),mounted=useRef(true);
    useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
    const act=async(fn:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError("");try{await fn();}catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}finally{if(mounted.current)setBusy(false);}};
    const refresh=async(w:ClipRefinementWorkspace)=>{
        if(!session)return;
        const {candidates:rows,...next}=await clipRefinementCandidates(session,{episodeId,clipId,workspaceId:w.workspaceId});
        if(mounted.current){setWorkspace(next);setCandidates(rows);setReview(undefined);setVisible(true);}
    };
    const open=()=>void act(async()=>{
        if(!session||!host)return;
        const next=await openClipRefinement(session,{episodeId,clipId});
        if(!mounted.current)return;
        setWorkspace(next);setReview(undefined);setVisible(false);opened.current=true;
        host.openCanvas({projectId:next.workspaceId,nodeId:next.nodeId,segmentId:next.segmentId});
    });
    useEffect(()=>{
        if(!host?.visible&&opened.current&&workspace){opened.current=false;void act(()=>refresh(workspace));}
    },[host?.visible,workspace]);
    const adopt=()=>void act(async()=>{
        if(!session||!workspace||!review)return;
        const r=await adoptClipRefinement(session,{episodeId,clipId,workspaceId:workspace.workspaceId,candidateId:review.candidate.id,
            expectedInputHash:review.inputHash,expectedSelectionVersion:review.selectionVersion,operationId:review.operationId});
        if(!mounted.current)return;
        folder.acceptSnapshot(r.snapshot);setReview(undefined);onAdopted();await refresh(workspace);
    });
    return <>
        <Button size="small" disabled={disabled||!session||!host||busy} onClick={open}>精修镜头</Button>
        {workspace&&<Button size="small" disabled={disabled||busy} onClick={()=>void act(()=>refresh(workspace))}>精修候选</Button>}
        {error&&!visible&&<span role="alert" className="text-xs text-destructive">{error}</span>}
        <Modal open={visible} title="片段精修候选" width={760} onCancel={()=>{if(!busy)setVisible(false);}} footer={<Button disabled={busy} onClick={()=>setVisible(false)}>关闭</Button>}>
            <p className="text-sm text-muted-foreground">实验画布独立保存。仅明确采纳的候选视频进入正式选片，提示词、镜头、参考素材及模型保持不变。</p>
            {workspace&&workspace.seedHash!==workspace.inputHash&&<p className="text-orange-500">正式输入与实验开始时已不同，请确认候选仍然适用。</p>}
            {error&&<p role="alert" className="text-destructive">{error}</p>}
            {!candidates.length&&<p>暂无已核验的成功候选视频</p>}
            {candidates.map(c=><article key={c.id} className="my-2 rounded border border-border p-2">
                <video controls preload="metadata" className="w-full max-h-52" src={backendMediaUrl(c.storageKey)}/>
                <p>{c.model} · {c.durationMs?c.durationMs/1000+"s":"时长待核验"}</p>
                <details><summary>实际提交提示词</summary><pre className="whitespace-pre-wrap">{c.prompt??"无证据"}</pre></details>
                <Button disabled={disabled||busy} onClick={()=>workspace&&setReview({candidate:c,operationId:crypto.randomUUID(),inputHash:workspace.inputHash,selectionVersion:workspace.selectionVersion})}>仅采用此视频</Button>
            </article>)}
            {review&&<div className="mt-2 border border-border p-2">
                <p>确认采用此候选？将保留当前视频的历史版本，不修改正式创作稿。</p>
                <Button disabled={disabled||busy} type="primary" loading={busy} onClick={adopt}>确认采用</Button>
                <Button disabled={busy} onClick={()=>setReview(undefined)}>取消</Button>
            </div>}
        </Modal>
    </>;
}

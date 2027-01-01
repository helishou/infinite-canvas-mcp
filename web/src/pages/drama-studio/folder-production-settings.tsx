import {useEffect,useMemo,useState} from "react";
import {Alert,App,Button,Input,Select} from "antd";
import {folderModels,type FolderSnapshot,type FolderDraft} from "@/services/folder-project-api";
import {StudioDirectingRules} from "./studio-directing-rules";
import type {StudioFolderState} from "./studio-project-source";

type Defaults={model:string;size:string};
const values=(snapshot:FolderSnapshot):Defaults=>({model:snapshot.project.videoModel??"",size:snapshot.project.videoSize??""});
export function folderDefaultsDraft(snapshot:FolderSnapshot,original:FolderDraft,defaults:Defaults):FolderDraft{
    if(original.file!=="project.json"||JSON.parse(original.baseline).id!==snapshot.project.id)throw Error("工程身份已变化");
    const manifest=JSON.parse(original.baseline);
    const model=defaults.model.trim(),size=defaults.size.trim();
    if(size&&!/^[1-9]\d*x[1-9]\d*$/.test(size))throw Error("尺寸应为宽x高，例如 864x480");
    if(model)manifest.videoModel=model;else delete manifest.videoModel;
    if(size)manifest.videoSize=size;else delete manifest.videoSize;
    return {...original,text:JSON.stringify(manifest,null,2)+"\n"};
}
function basisOf(snapshot:FolderSnapshot):FolderDraft{
    const manifest=snapshot.files.find(f=>f.file==="project.json");
    if(!manifest)throw Error("缺少正式工程清单");
    return {file:manifest.file,baseline:manifest.text,baselineHash:manifest.sha256,text:manifest.text};
}

/** Same Studio settings entry, only fields that actually affect file production.
 * Persist through the formal manifest and merge against the original basis. */
export function FolderProductionSettings({folder,episodeId}:{folder:StudioFolderState;episodeId:string|null}){
    const snapshot=folder.snapshot;
    if(!snapshot)return <p className="p-4 text-sm text-muted-foreground">文件工程尚未打开</p>;
    return <Editor key={snapshot.sessionId} folder={folder} snapshot={snapshot} episodeId={episodeId}/>;
}
function Editor({folder,snapshot,episodeId}:{folder:StudioFolderState;snapshot:FolderSnapshot;episodeId:string|null}){
    const {message}=App.useApp();
    const [basis,setBasis]=useState(()=>basisOf(snapshot)),[draft,setDraft]=useState(()=>values(snapshot));
    const [models,setModels]=useState<{id:string;name:string}[]>([]),[error,setError]=useState(""),[saving,setSaving]=useState(false);
    const stored=useMemo(()=>{const p=JSON.parse(basis.baseline);return {model:p.videoModel??"",size:p.videoSize??""};},[basis]);
    const dirty=stored.model!==draft.model||stored.size!==draft.size;
    const sizeValid=!draft.size.trim()||/^[1-9]\d*x[1-9]\d*$/.test(draft.size.trim());
    const options=useMemo(()=>{const available=models.map(m=>({value:m.id,label:m.name}));if(draft.model&&!available.some(m=>m.value===draft.model))available.push({value:draft.model,label:draft.model+"（未登记或目录暂不可用）"});return available;},[models,draft.model]);
    useEffect(()=>{
        let alive=true;
        void folderModels(snapshot.sessionId).then(r=>{if(alive)setModels(r.models);}).catch(e=>{if(alive)setError(e instanceof Error?e.message:String(e));});
        return()=>{alive=false;};
    },[snapshot.sessionId]);
    // External independent edits are merged against the baseline. Do not
    // silently rebase an unsaved model or size field over a concurrent writer.
    useEffect(()=>{if(!dirty&&!saving){setBasis(basisOf(snapshot));setDraft(values(snapshot));}},[snapshot,dirty,saving]);
    const save=async()=>{
        if(!dirty||!sizeValid||saving)return;
        if(draft.model!==stored.model&&draft.model&&!models.some(m=>m.id===draft.model)){setError("请选择已登记的固定视频工作流");return;}
        setSaving(true);setError("");
        try{const next=await folder.saveFile(folderDefaultsDraft(snapshot,basis,draft));setBasis(basisOf(next));setDraft(values(next));message.success("剧目视频默认设置已保存");}
        catch(e){setError(e instanceof Error?e.message:String(e));}
        finally{setSaving(false);}
    };
    return <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3" data-studio-settings data-folder-production-settings>
        <header className="flex items-center justify-between gap-2"><h2 className="text-base font-semibold">制作设置</h2><span className="text-xs text-muted-foreground">文件工程 · 正式文件保存</span></header>
        <section className="space-y-3 rounded-lg border border-border bg-card p-4">
            <h3 className="font-semibold">视频默认设置</h3>
            <p className="text-xs text-muted-foreground">用于没有分集或段级指定值的剧情段；已选视频和历史版本保持不变，单段、批量及后台生产按预检实际输入执行。</p>
            {error&&<Alert type="warning" title={error}/>}
            <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-sm"><span>默认视频模型</span>
                    <Select aria-label="默认视频模型" className="w-full" allowClear value={draft.model||undefined} placeholder="沿用引擎默认" options={options} onChange={model=>setDraft(p=>({...p,model:model??""}))} disabled={saving}/>
                </label>
                <label className="space-y-1 text-sm"><span>默认视频尺寸（宽x高）</span>
                    <Input aria-label="默认视频尺寸" value={draft.size} placeholder="模型默认 · 例如 864x480" status={sizeValid?undefined:"error"} onChange={e=>setDraft(p=>({...p,size:e.target.value}))} disabled={saving}/>
                </label>
            </div>
            <div className="flex gap-2">
                <Button disabled={!dirty||saving} onClick={()=>{setBasis(basisOf(snapshot));setDraft(values(snapshot));setError("");}}>还原</Button>
                <Button type="primary" disabled={!dirty||!sizeValid||folder.loading||!!folder.error} loading={saving} onClick={()=>void save()} data-studio-settings-save>保存设置</Button>
            </div>
        </section>
        <StudioDirectingRules dramaId={snapshot.project.id} episodeId={episodeId} folder={folder} onSaved={folder.refresh}/>
        <p className="text-xs text-muted-foreground">后台生产以正式分镜、已保存参数和确认过的生成计划为准。旧数据库自动改编、预算与制作池设置不适用于此工程。</p>
    </div>;
}

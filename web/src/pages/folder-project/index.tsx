import { FolderDeliveryPanel } from "./delivery-panel";
import { FolderReviewPanel } from "./review-panel";
import { FolderReferencePanel } from "./reference-panel";
import { FolderBatchExecutionPanel } from "./batch-execution-panel";
import { FolderExecutionPanel } from "./execution-panel";
import { SegmentEditorSplit } from "../drama-studio/studio-segment-editor-layout";
import { folderShotField, folderShotFields, patchFolderShotField, type FolderShotField } from "./shot-fields";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, Input, Modal, Select, Tag } from "antd";
import { FolderOpen, RefreshCw, Save, FileText, Film, Image } from "lucide-react";
import { useTranslation } from "react-i18next";
import localforage from "localforage";
import { getCanvasDraftSessionId, initializeCanvasDraftSession } from "@/lib/canvas/canvas-draft-session";
import { BackendApiError, getBackendUrl } from "@/services/backend-api";
import { openFolder, refreshFolder, saveFolder, folderMedia, type FolderSnapshot, type FolderDraft, type FolderConflict } from "@/services/folder-project-api";

const draftStore=localforage.createInstance({name:"infinite-canvas",storeName:"folder_authoring_drafts_v2"});
const recentKey="folder-project:recent";
const resumeKey=(backend:string)=>recentKey+":opened:"+backend;
const previousFolder=(backend:string):{directory:string;id:string}|null=>{try{const value=JSON.parse(localStorage.getItem(resumeKey(backend))??"null");return value&&typeof value.directory==="string"&&typeof value.id==="string"?value:null;}catch{return null;}};
const recent=()=>{try{return localStorage.getItem(recentKey)??"";}catch{return "";}};
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
const draftKey=(directory:string,id:string)=>JSON.stringify([getBackendUrl(),getCanvasDraftSessionId(),directory,id]);

export default function FolderProjectPage(){
    const {t}=useTranslation();
    const label=(k:string)=>t("folderProject."+k);
    const [directory,setDirectory]=useState(recent),[openedDirectory,setOpenedDirectory]=useState(""),[title,setTitle]=useState("");
    const [snapshot,setSnapshot]=useState<FolderSnapshot|null>(null),[drafts,setDrafts]=useState<Record<string,FolderDraft>>({});
    const [episode,setEpisode]=useState(""),[file,setFile]=useState(""),[clip,setClip]=useState("");
    const [ratio,setRatio]=useState(65);
    const [reviewOpen,setReviewOpen]=useState(false);
    const editingVideoRef=useRef<HTMLVideoElement>(null);
    const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
    const [readError,setReadError]=useState("");
    const [conflict,setConflict]=useState<FolderConflict|null>(null);
    const [create,setCreate]=useState(false);
    const current=useRef(snapshot),draftRef=useRef(drafts),busyRef=useRef(false),storageKey=useRef(""),openedBackend=useRef(""),epoch=useRef(0);
    const draftWrite=useRef(Promise.resolve<unknown>(undefined));
    const updateDrafts=(next:Record<string,FolderDraft>)=>{
        draftRef.current=next;setDrafts(next);
        const key=storageKey.current;
        if(key)draftWrite.current=draftWrite.current.catch(()=>{}).then(()=>draftStore.setItem(key,next)).catch(e=>setError(errorText(e)));
    };
    const accept=(next:FolderSnapshot)=>{
        current.current=next;setSnapshot(next);
        // Keep current selections by stable IDs; no reload/navigation or video reset.
        setEpisode(id=>Object.hasOwn(next.episodes,id)?id:next.project.episodes[0]??"");
        setFile(f=>next.files.some(row=>row.file===f)||Object.hasOwn(draftRef.current,f)?f:"");
        setError("");
    };
    const refresh=async(signal?:AbortSignal)=>{
        const s=current.current,run=epoch.current;
        if(!s||busyRef.current)return;
        if(openedBackend.current!==getBackendUrl()){setReadError(label("reopen"));return;}
        try{
            const next=await refreshFolder(s.sessionId,s.revision,signal);
            if(signal?.aborted||epoch.current!==run||busyRef.current||current.current?.revision!==s.revision)return;
            setReadError("");
            if(!("unchanged" in next)){
                accept(next);setNotice(label("externalChanged"));
            }
        }catch(e){
            if(signal?.aborted||epoch.current!==run||busyRef.current)return;
            if(e instanceof BackendApiError&&e.details.code==="FOLDER_SESSION_EXPIRED"){
                try{
                    const next=await openFolder(s.directory);
                    if(signal?.aborted||epoch.current!==run||busyRef.current||openedBackend.current!==getBackendUrl())return;
                    if(next.project.id!==s.project.id||next.directory!==s.directory)throw Error(label("identityChanged"));
                    epoch.current++;accept(next);setReadError("");setNotice(label("reconnected"));
                }catch(reopenError){if(!signal?.aborted&&epoch.current===run)setReadError(errorText(reopenError));}
            }else setReadError(errorText(e));
        }
    };
    useEffect(()=>{
        if(!snapshot?.sessionId)return;
        let controller:AbortController|null=null;
        const tick=()=>{if(document.hidden||busyRef.current||controller)return;const c=new AbortController();controller=c;void refresh(c.signal).finally(()=>{if(controller===c)controller=null;});};
        const timer=window.setInterval(tick,3000);
        window.addEventListener("focus",tick);
        return()=>{window.clearInterval(timer);window.removeEventListener("focus",tick);controller?.abort();};
    },[snapshot?.sessionId]);
    useEffect(()=>{
        const protect=(e:BeforeUnloadEvent)=>{if(Object.keys(draftRef.current).length){e.preventDefault();e.returnValue="";}};
        window.addEventListener("beforeunload",protect);return()=>window.removeEventListener("beforeunload",protect);
    },[]);
    const open=async(init=false,restore?:{directory:string;id:string})=>{
        const requested=restore?.directory??directory.trim();
        if(!requested||busyRef.current)return;
        busyRef.current=true;setBusy(true);setError("");setNotice("");epoch.current++;
        try{
            await initializeCanvasDraftSession();
            await draftWrite.current;
            const backend=getBackendUrl(),next=await openFolder(requested,init?title.trim():undefined);
            if(backend!==getBackendUrl())throw Error(label("reopen"));
            if(restore&&(next.project.id!==restore.id||next.directory!==restore.directory))throw Error(label("identityChanged"));
            const key=draftKey(next.directory,next.project.id);
            const saved=await draftStore.getItem<Record<string,FolderDraft>>(key);
            if(backend!==getBackendUrl())throw Error(label("reopen"));
            storageKey.current=key;openedBackend.current=getBackendUrl();draftRef.current=saved??{};setDrafts(saved??{});
            setOpenedDirectory(next.directory);setDirectory(next.directory);try{localStorage.setItem(recentKey,next.directory);localStorage.setItem(resumeKey(backend),JSON.stringify({directory:next.directory,id:next.project.id}));}catch{}
            setFile("");setClip("");setReviewOpen(false);setConflict(null);setReadError("");accept(next);setCreate(false);
        }catch(e){setError(errorText(e));}
        finally{busyRef.current=false;setBusy(false);}
    };
    useEffect(()=>{const saved=previousFolder(getBackendUrl());if(saved?.directory&&saved?.id)void open(false,saved);},[]);
    const source=snapshot?.files.find(row=>row.file===file),draft=drafts[file],text=draft?.text??source?.text??"";
    const editFile=(target:string,value:string)=>{
        const source=current.current?.files.find(row=>row.file===target),draft=draftRef.current[target];
        if(!source&&!draft)return;
        const next={...draftRef.current};
        if(value===source?.text)delete next[target];
        else next[target]={file:target,baseline:draft?.baseline??source!.text,baselineHash:draft?.baselineHash??source!.sha256,text:value};
        updateDrafts(next);
    };
    const edit=(value:string)=>editFile(file,value);
    const save=async(override?:FolderDraft)=>{
        const s=current.current,d=override??draftRef.current[file];
        if(!s||!d||busyRef.current)return;
        if(openedBackend.current!==getBackendUrl()){setError(label("reopen"));return;}
        busyRef.current=true;setBusy(true);setError("");epoch.current++;
        try{
            await draftWrite.current;
            const next=await saveFolder(s.sessionId,d),remaining={...draftRef.current};
            // The textarea is disabled during save. Preserve unrelated drafts.
            delete remaining[d.file];updateDrafts(remaining);accept(next);setConflict(null);
            setNotice(label(next.merged?"merged":"saved"));
        }catch(e){
            if(e instanceof BackendApiError&&e.details.code==="FOLDER_MERGE_CONFLICT")setConflict(e.details as unknown as FolderConflict);
            else setError(errorText(e));
        }finally{busyRef.current=false;setBusy(false);}
    };
    const ep=snapshot?.episodes[episode];
    const clips=ep?ep.scenes.flatMap(id=>(ep.sceneRecords[id]?.clips??[]).map(c=>({...c,sceneId:id}))):[];
    const currentClip=clips.find(c=>c.id===clip)??clips[0],refs=snapshot?.references.find(r=>r.episodeId===episode&&r.clipId===currentClip?.id);
    const selected=currentClip&&ep?.selections[currentClip.id];
    const video=selected&&snapshot?folderMedia(snapshot,selected.file):undefined;
    const reviewSlots=clips.map(c=>{
        const selection=ep?.selections[c.id];
        return {id:c.id,sceneId:c.sceneId,src:snapshot&&selection&&/\.(mp4|webm)$/i.test(selection.file)?folderMedia(snapshot,selection.file):undefined};
    });
    const visibleFiles=snapshot?.files.filter(row=>row.file==="project.json"||row.file.startsWith("story/")||row.file.startsWith("assets/")||row.file.startsWith("episodes/"+episode+"/"))??[];
    const selectClip=(id:string)=>{setClip(id);setFile("episodes/"+episode+"/prompts/"+id+".md");};
    const sceneFile=currentClip?"episodes/"+episode+"/scenes/"+currentClip.sceneId+".json":"";
    const sceneDraft=drafts[sceneFile];
    const sceneSource=snapshot?.files.find(row=>row.file===sceneFile);
    let shotRows=ep?.sceneRecords[currentClip?.sceneId??""]?.shots??[];
    let validScene=true;
    if(sceneDraft)try{
        const raw=JSON.parse(sceneDraft.text);
        if(!Array.isArray(raw.shots)||!raw.shots.every((row:unknown)=>row&&typeof row==="object"&&typeof (row as {id?:unknown}).id==="string"))throw Error("Invalid shots");
        shotRows=raw.shots;
    }catch{validScene=false;}
    const editShot=(id:string,field:FolderShotField,value:string)=>{
        if(!sceneSource||!validScene||busyRef.current)return;
        const next=patchFolderShotField(draftRef.current[sceneFile]?.text??sceneSource.text,id,field,value);
        if(next!==null)editFile(sceneFile,next);
    };
    return <main className="min-h-full bg-background p-4 text-foreground sm:p-6" data-testid="folder-project-page" data-drama-studio="folder-shell">
        <header className="mb-4 flex flex-wrap items-center gap-2">
            <FolderOpen className="size-5 text-primary"/><h1 className="text-xl font-semibold">{label("studioEntry")}</h1>
            <a className="text-sm text-primary hover:underline" href="/drama-studio">{label("databaseEntry")}</a>
            <Tag>{label("fileAuthority")}</Tag>
            <span className="ml-auto text-sm text-muted-foreground">{label("explicitExecution")}</span>
        </header>
        <div className="mb-3 flex flex-wrap gap-2">
            <Input aria-label={label("directory")} placeholder={label("directory")} value={directory} onChange={e=>setDirectory(e.target.value)} className="!min-w-60 !flex-1" disabled={busy}/>
            <Button icon={<FolderOpen className="size-4"/>} type="primary" disabled={!directory.trim()} loading={busy} onClick={()=>void open()}>{label("open")}</Button>
            <Button disabled={!directory.trim()||busy} onClick={()=>setCreate(true)}>{label("new")}</Button>
            {snapshot&&<Button icon={<RefreshCw className="size-4"/>} disabled={busy} onClick={()=>void refresh()}>{label("refresh")}</Button>}
        </div>
        {(error||readError)&&<Alert type="error" className="mb-3" showIcon title={label("lastValid")} description={error||readError}/>}
        {notice&&<Alert type="success" className="mb-3" closable onClose={()=>setNotice("")} title={notice}/>}
        {snapshot?<div data-testid="folder-opened" className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card p-3">
                <h2 className="text-lg font-semibold">{snapshot.project.title}</h2><span className="truncate text-xs text-muted-foreground">{openedDirectory}</span>
                <Tag color={Object.keys(drafts).length?"orange":"green"}>{label(Object.keys(drafts).length?"unsaved":"saved")} {Object.keys(drafts).length||""}</Tag>
                <Select aria-label={label("episode")} value={episode||undefined} style={{minWidth:160}} options={snapshot.project.episodes.map(id=>({value:id,label:snapshot.episodes[id].title}))}
                    onChange={id=>{setReviewOpen(false);setEpisode(id);setClip("");setFile("episodes/"+id+"/script.md");}}/>
                {ep&&<FolderBatchExecutionPanel key={JSON.stringify(["batch",snapshot.sessionId,episode])} snapshot={snapshot} episodeId={episode} clips={clips.map((c,i)=>({id:c.id,title:(i+1)+" · "+c.sceneId+" · "+c.id}))} enabled={!busy&&!readError&&!Object.keys(drafts).length}/>}
                {ep&&<FolderDeliveryPanel key={JSON.stringify(["delivery",snapshot.sessionId,episode])} snapshot={snapshot} episodeId={episode} enabled={!busy&&!readError&&!Object.keys(drafts).length}/>}
            </div>
            <div className="grid gap-3 lg:grid-cols-[minmax(170px,220px)_minmax(0,1fr)]">
                <aside className="max-h-[76vh] overflow-auto rounded-lg border border-border bg-card p-3">
                    <h3 className="mb-2 font-semibold">{label("files")}</h3>
                    {visibleFiles.map(row=><button type="button" key={row.file} title={row.file} onClick={()=>setFile(row.file)}
                        className={"mb-1 flex w-full items-start gap-2 break-all rounded p-2 text-left text-xs hover:bg-muted "+(file===row.file?"bg-muted text-primary":"")}>
                        <FileText className="size-3 shrink-0"/><span>{row.file.startsWith("episodes/"+episode+"/")?row.file.slice(("episodes/"+episode+"/").length):row.file}</span>{drafts[row.file]&&<span className="text-orange-500">●</span>}</button>)}
                    {Object.values(drafts).filter(d=>!snapshot.files.some(f=>f.file===d.file)).map(d=><button key={d.file} className="block break-all rounded p-2 text-left text-xs text-orange-500" onClick={()=>setFile(d.file)}>{d.file} · {label("removed")}</button>)}
                </aside>
                <div className="min-w-0 rounded-lg border border-border bg-card"><SegmentEditorSplit ratio={ratio} onRatioChange={setRatio} tabs={<div className="flex flex-wrap gap-2 items-center">{label("storyboard")} {clips.map((c,i)=><Button key={c.id} type={currentClip?.id===c.id?"primary":"default"} onClick={()=>selectClip(c.id)}>{i+1}</Button>)}</div>} main={<section className="min-w-0 space-y-3">
                    {ep&&<div className="rounded-lg border border-border bg-card p-3">
                        {currentClip&&<div className="mt-2 divide-y divide-border">{currentClip.shotIds.map(id=>{
                            const shot=shotRows.find(s=>s.id===id);
                            return shot?<div key={id} className="py-3 space-y-2 text-sm" data-folder-shot={id}><div className="flex justify-between"><span className="font-medium">{label("shot")} {currentClip.shotIds.indexOf(id)+1}</span><span>{shot.duration}s</span></div>
                                {folderShotFields.map(field=>{
                                    const {value,editable}=folderShotField(shot,field);
                                    const disabled=!validScene||busy||!sceneSource||!editable;
                                    return <label key={field} className="block"><span className="text-xs text-muted-foreground">{label(field)}</span>
                                        <Input.TextArea aria-label={label(field)+" "+id} value={value} autoSize={{minRows:1,maxRows:5}} disabled={disabled} onChange={e=>editShot(id,field,e.target.value)}/>
                                    </label>;
                                })}
                            </div>:null;
                        })}<div className="flex flex-wrap gap-2"><Button size="small" onClick={()=>setFile(sceneFile)}>{label("editScene")}</Button><Button size="small" type="primary" disabled={!sceneDraft||!validScene||busy} onClick={()=>void save(draftRef.current[sceneFile])}>{label("saveShots")}</Button></div></div>}
                    </div>}
                    <div className="rounded-lg border border-border bg-card p-3">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                            <h3 className="min-w-0 flex-1 break-all text-sm font-medium">{file||label("chooseFile")}</h3>
                            {draft&&source&&source.sha256!==draft.baselineHash&&<Tag color="orange">{label("externalPending")}</Tag>}
                            <Button icon={<Save className="size-4"/>} type="primary" disabled={!draft||!source||busy} onClick={()=>void save()}>{label("save")}</Button>
                        </div>
                        {file&&(source||draft)?<Input.TextArea aria-label={label("editor")} value={text} onChange={e=>edit(e.target.value)} onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="s"&&!e.nativeEvent.isComposing){e.preventDefault();void save();}}} disabled={busy} autoSize={{minRows:15,maxRows:30}} className="font-mono text-sm"/>:<div className="p-8 text-center text-muted-foreground">{label("chooseFile")}</div>}
                    </div>
                </section>} side={<aside className="min-w-0 space-y-3">
                    <div className="rounded-lg border border-border bg-card p-3">
                        <h3 className="mb-2 flex items-center gap-2 font-semibold"><Film className="size-4"/>{label("selectedVideo")}</h3>
                        {video?<video ref={editingVideoRef} key={video} controls playsInline preload="metadata" className="w-full rounded bg-black" src={video}/>:<div className="py-6 text-center text-sm text-muted-foreground">{label("noVideo")}</div>}
                        {video&&<p className="mt-1 text-xs text-muted-foreground">{label("selectionDetails")}</p>}
                        {ep&&<Button size="small" className="!mt-2 !w-full" icon={<Film className="size-3.5"/>} disabled={busy||!!readError||!reviewSlots.some(row=>row.src)} onClick={()=>{editingVideoRef.current?.pause();setReviewOpen(true);}}>{t("studioLayout.finalPreviewCurrentSegments")}</Button>}
                    </div>
                    {currentClip&&snapshot.continuity?.[episode]&&<section className="rounded-lg border border-border bg-card p-3 space-y-2" data-testid="folder-continuity">
                        <h3 className="font-semibold">{label("continuity")}</h3>
                        {snapshot.continuity[episode].rows.filter(r=>r.from===currentClip.id||r.to===currentClip.id).map(r=><div key={r.from+"→"+r.to} className="text-xs">
                            <div>{clips.findIndex(c=>c.id===r.from)+1} → {clips.findIndex(c=>c.id===r.to)+1} · <Tag color={r.executionBlocked?"orange":r.status==="cut"?"green":undefined}>{label("continuity_"+r.status)}</Tag></div>
                            {r.decision&&<p>{r.decision.reason} {r.decision.tailFrame?" · "+label("continuity_tail"):""}{r.decision.motionContext?" · Motion Context":""}{r.decision.videoContinuation?" · "+label("continuity_video"):""}</p>}
                            {r.executionBlocked&&<p className="text-orange-500">{label("continuityBlocked")}</p>}
                            {r.findings.map(f=><p key={f.code} className="text-muted-foreground">{f.message}</p>)}
                        </div>)}
                        {snapshot.continuity[episode].orphaned.map((r,i)=><p key={i} className="text-xs text-orange-500">{r.message}</p>)}
                        <p className="text-xs text-muted-foreground">{label("continuityHint")}</p>
                    </section>}
                    {currentClip&&<FolderReferencePanel key={JSON.stringify(["references",snapshot.sessionId,episode,currentClip.sceneId])} snapshot={snapshot} episodeId={episode} sceneId={currentClip.sceneId} enabled={!busy&&!readError&&!Object.keys(drafts).length} accept={next=>{if(current.current?.sessionId===next.sessionId&&!busyRef.current){epoch.current++;accept(next);}}}/>}
                    {currentClip&&<FolderExecutionPanel key={JSON.stringify(["execution",snapshot.sessionId,episode,currentClip.id])} snapshot={snapshot} episodeId={episode} clipId={currentClip.id}
                        hasDraft={Object.keys(drafts).length>0} selected={!!video} enabled={!busy&&!readError} accept={next=>{if(current.current?.sessionId===next.sessionId&&!busyRef.current){epoch.current++;accept(next);}}}/>}
                    <div className="rounded-lg border border-border bg-card p-3">
                        <h3 className="mb-2 flex items-center gap-2 font-semibold"><Image className="size-4"/>{label("refs")}</h3>
                        <div className="grid grid-cols-2 gap-2">{refs?.references.map(r=>{const lookName=(snapshot.assets[r.assetId]?.looks?.[r.lookId] as any)?.name||r.lookId;return <div key={r.picture} className="min-w-0"><img className="aspect-video w-full rounded bg-muted object-contain" src={folderMedia(snapshot,r.file)} alt={r.name}/><p className="truncate text-xs">{r.picture} · {r.name} · {lookName}</p></div>;})}</div>
                        {refs?.issues.map((i,n)=><p key={n} className="text-xs text-red-500">{i.message}</p>)}
                        {refs?.warnings.map((w,n)=><p key={n} className="text-xs text-orange-500">{w}</p>)}
                    </div>
                </aside>}/></div>
            </div>
        </div>:<div className="rounded-lg border border-border bg-card p-8 text-center text-muted-foreground">{label("intro")}</div>}
        {reviewOpen&&ep&&<FolderReviewPanel key={JSON.stringify([snapshot?.project.id,episode])} slots={readError?reviewSlots.map(row=>({...row,src:undefined})):reviewSlots} title={ep.title} onClose={()=>setReviewOpen(false)}/>}
        <Modal open={create} title={label("new")} onCancel={()=>setCreate(false)} onOk={()=>void open(true)} okButtonProps={{disabled:!title.trim()||busy}} confirmLoading={busy}>
            <p className="mb-2 text-sm text-muted-foreground">{label("newHint")}</p><Input aria-label={label("title")} value={title} onChange={e=>setTitle(e.target.value)}/>
        </Modal>
        <Modal width={960} open={!!conflict} title={label("conflict")} onCancel={()=>{if(!busy)setConflict(null);}} footer={[
            <Button key="cancel" onClick={()=>setConflict(null)}>{label("keepDraft")}</Button>,
            <Button key="remote" onClick={()=>{if(!conflict)return;const next={...draftRef.current};delete next[conflict.file];updateDrafts(next);setConflict(null);void refresh();}}>{label("useRemote")}</Button>,
            <Button key="local" type="primary" loading={busy} onClick={()=>{if(conflict)void save({file:conflict.file,baseline:conflict.remote,baselineHash:conflict.remoteHash,text:draftRef.current[conflict.file]?.text??conflict.local});}}>{label("useLocal")}</Button>
        ]}>
            {conflict&&<><p className="mb-2 text-sm">{conflict.file} · {conflict.conflicts.map(c=>c.path).join(", ")}</p>
            <div className="grid grid-cols-2 gap-3"><div><h4>{label("localText")}</h4><pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{conflict.local}</pre></div>
            <div><h4>{label("remoteText")}</h4><pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{conflict.remote}</pre></div></div></>}
        </Modal>
    </main>;
}

import { useEffect,useMemo,useRef,useState } from "react";
import { App } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { backendVideoPosterUrl, fetchDirectorPromptAudit, request, type DirectorPromptReport } from "@/services/backend-api";
import { dialogueIssueWindow, dialogueSourceMatches, recordDialogueListeningReview, type EpisodeAuditResponse, type EpisodeSegmentAudit, type DialogueAuditIssue } from "./studio-dialogue-audit";
import { StudioVisualReview } from "./studio-visual-review";

export type QualitySlot = {
    targetId: string; storageKey?: string; generationLogId?: string; sha256?: string; playable: boolean; outdated?: boolean;
};
export type QualityCue = {targetId:string;storageKey:string;generationLogId?:string;sha256:string;seconds:number};
type VisualClip = DirectorPromptReport["clips"][number];
type Continuity = NonNullable<DirectorPromptReport["continuity"]>[number];
type State = "missing"|"not_checked"|"insufficient"|"review"|"observed";
export type QualityScope = {episodeId:string;sourceHash?:string;revision?:number};
type ReviewRow = {
    slot:QualitySlot; index:number; clip?:VisualClip; audio?:EpisodeSegmentAudit;
    visualState:State; audioState:State; archiveState:"missing"|"insufficient"|"verified";
};
const shaValid=(sha?:string|null):sha is string=>!!sha&&/^[a-f0-9]{64}$/.test(sha);
const sameSelection=(slot:QualitySlot,selected?:{storageKey:string;generationLogId?:string|null;selectedGenerationLogId?:string|null;sha256?:string|null}|null)=>
    !!selected&&!!slot.storageKey&&slot.playable&&selected.storageKey===slot.storageKey&&
    ((selected.selectedGenerationLogId!==undefined?selected.selectedGenerationLogId:selected.generationLogId)||"")===(slot.generationLogId||"")&&(!slot.sha256||!selected.sha256||slot.sha256===selected.sha256);
const one=<T,>(matches:T[])=>matches.length===1?matches[0]:undefined;

/** This component does not create review truths. It joins existing read-only evidence to the exact formal selected take. */
export function qualityRows(scope:QualityScope,slots:QualitySlot[],director?:DirectorPromptReport,audio?:EpisodeAuditResponse):ReviewRow[] {
    const directorCurrent=director?.episodeId===scope.episodeId&&scope.revision!=null&&director.productionRevision===scope.revision
        &&(!scope.sourceHash||director.sourceHash===scope.sourceHash);
    const audioCurrent=audio&&(scope.sourceHash||scope.revision!=null)&&dialogueSourceMatches(scope.sourceHash,scope.revision,audio);
    return slots.map((slot,index)=>{
        const unique=!!slot.targetId&&slots.filter(s=>s.targetId===slot.targetId).length===1;
        const raw=unique&&directorCurrent?one(director!.clips.filter(c=>c.targetId===slot.targetId)):undefined;
        const clip=raw&&sameSelection(slot,raw.selectedVideo)?raw:undefined;
        const voice=unique&&audioCurrent?one(audio.segments.filter(c=>c.targetId===slot.targetId)):undefined;
        const audioRow=voice&&sameSelection(slot,{...voice,sha256:voice.verifiedSha256})?voice:undefined;
        // Evidence from one endpoint must not relabel bytes verified by another.
        const mismatch=!!(clip?.selectedVideo?.sha256&&audioRow?.verifiedSha256&&clip.selectedVideo.sha256!==audioRow.verifiedSha256);
        const visualScoped=clip?.reviewScope?.level==="current_references";
        const visualVerdict=clip?.modelObservation?.observation.verdict;
        const visualState:State=!slot.storageKey?"missing":!unique||!slot.playable||mismatch?"insufficient":
            !raw?"not_checked":!clip||!clip.reviewBasis||clip.reviewScope?.level==="unavailable"?"insufficient":
            clip.visualReview==="needs_repair"||visualVerdict==="possible_mismatch"?"review":
            clip.visualReview==="uncertain"||visualVerdict==="uncertain"?"insufficient":
            clip.visualReview==="consistent"||visualVerdict==="consistent_in_samples"?visualScoped?"observed":"insufficient":
            "not_checked";
        const report=audioRow?.report;
        const assessment=report?.assessment?.state;
        const audioState:State=!slot.storageKey?"missing":!unique||!slot.playable||mismatch?"insufficient":
            !voice?"not_checked":!audioRow?"insufficient":
            audioRow.reason?audioRow.reason==="not_requested"?"not_checked":"insufficient":
            !report?"not_checked":
            assessment==="not_checked"?"not_checked":
            assessment==="insufficient"||report.status==="inconclusive"?"insufficient":
            assessment==="asr_review"||report.status==="review"||report.issues?.some(i=>i.certainty!=="insufficient")?"review":
            report.issues?.some(i=>i.certainty==="insufficient")?"insufficient":
            !shaValid(audioRow.verifiedSha256)?"insufficient":
            assessment&&["asr_matched","no_dialogue_detected","verified_no_audio"].includes(assessment)?"observed":"insufficient";
        return {slot,index,clip:mismatch?undefined:clip,audio:mismatch?undefined:audioRow,visualState,audioState,
            archiveState:!slot.storageKey?"missing":!mismatch&&slot.playable&&clip?.selectedVideo?.sha256&&shaValid(clip.selectedVideo.sha256)?"verified":"insufficient"};
    });
}

export function qualityCue(slot:QualitySlot,sha:string|undefined|null,seconds:number):QualityCue|undefined {
    if (!slot.playable||!slot.storageKey||!slot.targetId||!shaValid(sha)||(slot.sha256&&slot.sha256!==sha)||!Number.isFinite(seconds)||seconds<0) return;
    return {targetId:slot.targetId,storageKey:slot.storageKey,generationLogId:slot.generationLogId,sha256:sha,seconds};
}
function edgeMatches(edge:Continuity["left"],slot:QualitySlot,clip?:VisualClip){
    return !!edge&&slot.playable&&edge.storageKey===slot.storageKey&&shaValid(edge.sha256)
        &&(!slot.sha256||edge.sha256===slot.sha256)&&(!clip?.selectedVideo?.sha256||edge.sha256===clip.selectedVideo.sha256);
}
export function qualityBoundaries(scope:QualityScope,reviewRows:ReviewRow[],director?:DirectorPromptReport) {
    const current=director?.episodeId===scope.episodeId&&scope.revision!=null&&director.productionRevision===scope.revision&&(!scope.sourceHash||director.sourceHash===scope.sourceHash);
    return reviewRows.slice(0,-1).map((leftRow,index)=>{
        const rightRow=reviewRows[index+1];
        const left=leftRow.slot,right=rightRow.slot;
        const row=current&&left.targetId&&right.targetId&&left.targetId!==right.targetId&&reviewRows.filter(r=>r.slot.targetId===left.targetId).length===1&&reviewRows.filter(r=>r.slot.targetId===right.targetId).length===1
            ?one((director?.continuity||[]).filter(r=>r.leftTargetId===left.targetId&&r.rightTargetId===right.targetId)):undefined;
        const edgesMatch=row&&edgeMatches(row.left,left,leftRow.clip)&&edgeMatches(row.right,right,rightRow.clip);
        const status:Continuity["status"]=!row?"not_checked":!edgesMatch?"insufficient":row.status;
        return {index,row,status,canCompare:left.playable&&right.playable&&!!left.storageKey&&!!right.storageKey};
    });
}
const buttonClass="rounded border border-border px-2 py-1 text-[11px] hover:bg-muted disabled:opacity-40";
const tone=(state:State)=>state==="review"?"text-amber-600 dark:text-amber-300":state==="missing"?"text-red-500":"text-muted-foreground";
function oldCues(report:EpisodeSegmentAudit["report"]):DialogueAuditIssue[]{
    if(report?.issues!==undefined)return report.issues;
    // Legacy receipts still provide useful candidate speech intervals. They cannot
    // be elevated to a current quality pass or confirmed finding.
    return (report?.unmatchedSpeech||[]).map(c=>({kind:"extra_speech",certainty:"suspected",start:c.start,end:c.end,text:c.text,message:""}));
}
export function StudioQualityReview({scope,dramaId,slots,finalKey,onLocate,onLocateSegment,onCompare,onChanged}: {
    scope:QualityScope; dramaId?:string|null; slots:QualitySlot[]; finalKey?:string;
    onLocate:(cue:QualityCue)=>boolean; onLocateSegment?: (targetId:string)=>void; onCompare:(index:number)=>void; onChanged?:()=>void;
}) {
    const {t}=useTranslation();
    const {modal,message}=App.useApp();
    const [reviewing,setReviewing]=useState(false);
    const reviewingRef=useRef(false);
    const [opened,setOpened]=useState(false);
    const [expandedTarget,setExpandedTarget]=useState("");
    const [showAll,setShowAll]=useState(false);
    const [seekError,setSeekError]=useState("");
    const scopeKey=[scope.episodeId,scope.sourceHash,scope.revision,slots.map(s=>[s.targetId,s.storageKey,s.generationLogId,s.sha256,s.playable,s.outdated])];
    const liveScope=JSON.stringify(scopeKey);
    const latestScope=useRef(liveScope);latestScope.current=liveScope;
    useEffect(()=>{latestScope.current=liveScope;return ()=>{latestScope.current="";};},[liveScope]);
    const opts={enabled:opened,refetchOnWindowFocus:false,retry:false,staleTime:60_000} as const;
    const visual=useQuery({...opts,queryKey:["studio-quality-visual",...scopeKey],queryFn:({signal})=>fetchDirectorPromptAudit(scope.episodeId,undefined,signal)});
    const audio=useQuery({...opts,queryKey:["studio-quality-audio",...scopeKey],queryFn:({signal})=>request<EpisodeAuditResponse>("GET",`/drama/episodes/${encodeURIComponent(scope.episodeId)}/dialogue-audit`,undefined,{signal})});
    const final=useQuery({...opts,enabled:opened&&!!finalKey,queryKey:["studio-quality-final",...scopeKey,finalKey],queryFn:({signal})=>request<EpisodeAuditResponse>("GET",`/drama/episodes/${encodeURIComponent(scope.episodeId)}/final-dialogue-audit?${new URLSearchParams({storageKey:finalKey||""})}`,undefined,{signal})});
    const director=visual.isFetching||visual.isError?undefined:visual.data;
    const voice=audio.isFetching||audio.isError?undefined:audio.data;
    const reviewed=useMemo(()=>qualityRows(scope,slots,director,voice),[scope.episodeId,scope.revision,scope.sourceHash,slots,director,voice]);
    const boundaries=useMemo(()=>qualityBoundaries(scope,reviewed,director),[scope.episodeId,scope.revision,scope.sourceHash,reviewed,director]);
    const technical=!final.isFetching&&!final.isError&&final.data&&dialogueSourceMatches(scope.sourceHash,scope.revision,final.data)
        &&final.data.segments.length>0&&final.data.segments.every(s=>s.storageKey===finalKey)?final.data.technical:undefined;
    const busy=visual.isFetching||audio.isFetching||final.isFetching;
    useEffect(()=>{
        if(!opened)return;
        const listener=(event:Event)=>{if((event as CustomEvent).detail===scope.episodeId)void audio.refetch();};
        window.addEventListener("studio-quality-review-marked",listener);
        return ()=>window.removeEventListener("studio-quality-review-marked",listener);
    },[opened,scope.episodeId,audio.refetch]);
    const refresh=()=>{void visual.refetch();void audio.refetch();if(finalKey)void final.refetch();};
    const seek=(cue:QualityCue|undefined)=>setSeekError(!cue||!onLocate(cue)?t("qualityReview.seekUnavailable"):"");
    const confirmListeningDecision=(slot:QualitySlot,row:EpisodeSegmentAudit,issue:DialogueAuditIssue,decision:NonNullable<DialogueAuditIssue["reviewed"]>["decision"])=>{
        if(reviewingRef.current||!voice?.taskId||voice.state!=="ready"||scope.revision==null||voice.revision!==scope.revision||!row.reviewBasis||!issue.id||!dialogueIssueWindow(issue)||!qualityCue(slot,row.verifiedSha256,issue.start!))return;
        const authorizedScope=liveScope;
        const taskId=voice.taskId,basis=row.reviewBasis,issueId=issue.id;
        modal.confirm({title:t("qualityReview.reviewDecision."+decision),content:t("qualityReview.reviewAfterListening"),okText:t("qualityReview.reviewRecorded"),
            onOk:async()=>{
                if(latestScope.current!==authorizedScope||reviewingRef.current){message.warning(t("qualityReview.seekUnavailable"));return;}
                reviewingRef.current=true;setReviewing(true);
                try{
                    await recordDialogueListeningReview(scope.episodeId,row.targetId,taskId,basis,issueId,decision);
                    if(latestScope.current===authorizedScope)message.success(t("qualityReview.reviewRecorded"));
                    window.dispatchEvent(new CustomEvent("studio-quality-review-marked",{detail:scope.episodeId}));
                }catch(e){message.error((e as Error).message||t("qualityReview.reviewFailed"));}
                finally{reviewingRef.current=false;setReviewing(false);}
            }
        });
    };
    const problems=reviewed.filter(r=>r.visualState==="review"||r.audioState==="review"||r.clip?.issues.some(i=>i.severity==="error")).length;
    const visible=showAll?reviewed:reviewed.filter(r=>r.visualState!=="observed"||r.audioState!=="observed"||r.archiveState!=="verified"||r.clip?.issues.length);
    return <section className="rounded-lg border border-border bg-card/50 p-3 text-xs space-y-2" data-studio-quality-review>
        <div className="flex items-center justify-between gap-2">
            <strong className="text-sm">{t("qualityReview.title")}</strong>
            <button className={buttonClass} type="button" aria-expanded={opened} disabled={!slots.length} onClick={()=>{setOpened(o=>!o);setSeekError("");}}>{t(opened?"qualityReview.collapse":"qualityReview.load")}</button>
        </div>
        <p className="text-muted-foreground">{t("qualityReview.scope")}</p>
        {opened&&<>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span aria-live="polite" data-studio-quality-summary>{busy?t("qualityReview.loading"):t("qualityReview.summary",{total:slots.length,problems,archives:reviewed.filter(r=>r.archiveState==="verified").length,visual:reviewed.filter(r=>r.visualState==="observed").length,audio:reviewed.filter(r=>r.audioState==="observed").length})}</span>
                <button className={buttonClass} type="button" onClick={refresh} disabled={busy}>{t("qualityReview.refresh")}</button>
            </div>
            {visual.error&&<p role="alert" className="text-amber-600 dark:text-amber-300">{t("qualityReview.visual")}: {visual.error.message}</p>}
            {audio.error&&<p role="alert" className="text-amber-600 dark:text-amber-300">{t("qualityReview.dialogue")}: {audio.error.message}</p>}
            {voice?.state==="pending"&&<p role="status" className="text-muted-foreground">{t("qualityReview.audioPending")}</p>}
            {finalKey&&<p data-studio-quality-final-proof className="text-muted-foreground">{t("qualityReview.finalTechnical")}: {t(technical?.state==="verified"?"qualityReview.finalVerified":"qualityReview.finalUnverified")}</p>}
            {seekError&&<p role="alert" className="text-amber-600 dark:text-amber-300">{seekError}</p>}
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={showAll} onChange={e=>setShowAll(e.target.checked)}/>{t("qualityReview.showAll")}</label>
            <ol className="space-y-2">
            {visible.map(({slot,index,clip,audio:audioRow,visualState,audioState,archiveState})=>{
                const video=clip?.selectedVideo;
                const sha=audioRow?.verifiedSha256;
                const modelObservations=clip?.modelObservation?.observation.observations||[];
                const modelVerdict=clip?.modelObservation?.observation.verdict;
                return <li key={index} className="rounded border border-border p-2 space-y-1" data-studio-quality-segment={slot.targetId}>
                    <div className="flex flex-wrap items-center justify-between gap-1">
                        <strong>{t("studioLayout.finalSegmentNumber",{segment:index+1})}</strong>
                        {onLocateSegment&&slot.targetId&&<button type="button" className={buttonClass} onClick={()=>onLocateSegment(slot.targetId)}>{t("qualityReview.openSegment")}</button>}
                    </div>
                    <p className="text-muted-foreground" data-studio-quality-archive={archiveState}>{t("qualityReview.archive")}: {t("qualityReview.archiveState."+archiveState)}{slot.outdated?" · "+t("qualityReview.outdated"):""}</p>
                    <div className="flex flex-wrap gap-2">
                        <span className={tone(visualState)} data-studio-quality-visual={visualState}>{t("qualityReview.visual")}: {t("qualityReview.state."+visualState)}</span>
                        <span className={tone(audioState)} data-studio-quality-audio={audioState}>{t("qualityReview.dialogue")}: {t("qualityReview.state."+audioState)}</span>
                    </div>
                    {(video?.provenance||video?.takeLineage)&&<details className="text-muted-foreground">
                        <summary className="cursor-pointer">{t("qualityReview.provenance")}{video?.provenance?": "+t("qualityReview.provenanceState."+video.provenance.state):""}</summary>
                        {video?.provenance?.reason&&<p>{video.provenance.reason}</p>}
                        {video?.takeLineage&&<p>{t("qualityReview.lineage."+video.takeLineage.kind)} · {t(video.takeLineage.sourceArchiveVerified?"qualityReview.originalArchiveVerified":"qualityReview.originalArchiveUnverified")}</p>}
                    </details>}
                    {clip?.reviewScope&&clip.reviewScope.level!=="current_references"&&<p className="text-muted-foreground">{t("qualityReview.scopeLevel."+clip.reviewScope.level)} {clip.reviewScope.reason||""}</p>}
                    {clip?.visualReceipt?.note&&<p className="break-words">{clip.visualReceipt.note}</p>}
                    {clip?.issues.map((issue,i)=><p key={i} className={issue.severity==="error"?"text-red-500":"text-muted-foreground"}>{issue.message}</p>)}
                    {modelVerdict&&modelVerdict!=="consistent_in_samples"&&modelObservations.map((item,i)=>{
                        const ms=clip?.modelObservation?.sampleTimesMs?.[item.sampleIndex];
                        const cue=ms==null?undefined:qualityCue(slot,video?.sha256,ms/1000);
                        return <div key={i} className="rounded bg-muted/50 p-1.5 space-y-1 break-words">
                            <p>{t("qualityReview.modelCandidate")}{ms!=null?` · ${(ms/1000).toFixed(2)}s`:""} · {item.note}</p>
                            {cue&&<button type="button" className={buttonClass} onClick={()=>seek(cue)}>{t("qualityReview.locate")}</button>}
                        </div>;
                    })}
                    {audioRow?.report?.assessment&&<p className="text-muted-foreground">{t("qualityReview.audio."+audioRow.report.assessment.state)} · {t(audioRow.report.assessment.humanListening?"qualityReview.someHumanListening":"qualityReview.notHumanListening")}</p>}
                    {audioRow?.reason&&<p className="text-muted-foreground">{t("qualityReview.audioReason")} {audioRow.reason}</p>}
                    {oldCues(audioRow?.report).map((issue,i)=>{
                        const range=dialogueIssueWindow(issue),cue=range&&qualityCue(slot,sha,range.start);
                        return <div key={i} className="rounded bg-muted/50 p-1.5 space-y-1 break-words" data-studio-quality-issue={issue.kind}>
                            <strong>{t("qualityReview.certainty."+issue.certainty)} · {t("qualityReview.issue."+issue.kind)}{range?` · ${range.start.toFixed(2)}–${range.end.toFixed(2)}s`:""}</strong>
                            {issue.message&&<p className="text-muted-foreground">{issue.message}</p>}
                            {issue.expectedText&&<p>{t("qualityReview.expected")}: {issue.expectedText}</p>}
                            {issue.text&&<p>{t("qualityReview.observed")}: {issue.text}</p>}
                            {issue.reviewed&&<p>{t("qualityReview.reviewRecorded")}: {t("qualityReview.reviewDecision."+issue.reviewed.decision)}</p>}
                            {cue?<div className="flex flex-wrap gap-1">
                                <button type="button" className={buttonClass} onClick={()=>seek(cue)}>{t("qualityReview.locate")}</button>
                                {audioRow&&voice?.state==="ready"&&voice.taskId&&scope.revision!=null&&voice.revision===scope.revision&&audioRow.reviewBasis&&issue.id&&
                                    (["confirmed","false_positive","uncertain"] as const).map(decision=><button key={decision} type="button" className={buttonClass}
                                        disabled={reviewing||busy} aria-pressed={issue.reviewed?.decision===decision} onClick={()=>confirmListeningDecision(slot,audioRow,issue,decision)}>{t("qualityReview.reviewDecision."+decision)}</button>)}
                            </div>:<p className="text-muted-foreground">{t("qualityReview.noTime")}</p>}
                        </div>;
                    })}
                    {clip&&<><button type="button" className={buttonClass} aria-expanded={expandedTarget===slot.targetId} onClick={()=>setExpandedTarget(s=>s===slot.targetId?"":slot.targetId)}>{t("qualityReview.visualDetails")}</button>
                        {expandedTarget===slot.targetId&&<StudioVisualReview key={clip.reviewBasis||clip.targetId} episodeId={scope.episodeId} dramaId={dramaId} clip={clip}
                            onSaved={refresh} onEditSaved={onChanged} onRepairQueued={()=>{onChanged?.();refresh();}} onLocateSample={ms=>seek(qualityCue(slot,video?.sha256,ms/1000))}/>}
                    </>}
                </li>;
            })}
            </ol>
            {boundaries.length>0&&<details className="rounded border border-border p-2">
                <summary className="cursor-pointer">{t("qualityReview.continuity")} · {boundaries.filter(b=>b.status==="reviewed_usable").length}/{boundaries.length} {t("qualityReview.boundariesObserved")}</summary>
                <ol className="mt-2 space-y-2">
                    {boundaries.map(({index,row,status,canCompare})=><li key={index} className="rounded bg-muted/40 p-1.5 space-y-1" data-studio-quality-boundary={index}>
                        <p>{t("qualityReview.boundary",{left:index+1,right:index+2})} · {t("qualityReview.boundaryState."+status)}</p>
                        {row?.crossScene&&<p className="text-muted-foreground">{t("qualityReview.crossScene")}</p>}
                        {row?.legacyReview&&<p className="text-muted-foreground">{t("qualityReview.legacyCut")}: {t("cutpoint.decision."+row.legacyReview)}</p>}
                        {canCompare&&<button type="button" className={buttonClass} onClick={()=>onCompare(index)}>{t("qualityReview.compare")}</button>}
                    </li>)}
                </ol>
            </details>}
            {director?.episodeId===scope.episodeId&&director.productionRevision===scope.revision&&director.nextEpisodeContinuity&&<details className="rounded border border-border p-2">
                <summary className="cursor-pointer">{t("qualityReview.crossEpisode")}: {t("qualityReview.boundaryState."+director.nextEpisodeContinuity.status)}</summary>
                <p className="text-muted-foreground">{t("qualityReview.crossEpisodeScope")}</p>
                <div className="grid grid-cols-2 gap-1">
                    {[director.nextEpisodeContinuity.left,director.nextEpisodeContinuity.right].map((edge,i)=><figure key={i}>
                        {edge&&shaValid(edge.sha256)&&edge.sampleTimesMs.length>0&&(i===1||!!reviewed.at(-1)&&edgeMatches(edge,reviewed.at(-1)!.slot,reviewed.at(-1)!.clip))
                            ?<img className="aspect-video w-full rounded object-contain bg-black" loading="lazy"
                                src={backendVideoPosterUrl(edge.storageKey,(i===0?edge.sampleTimesMs.at(-1)!:edge.sampleTimesMs[0])/1000)+`&reviewSha256=${edge.sha256}`}
                                alt={t(i?"qualityReview.nextStart":"qualityReview.thisEnd")}/>
                            :<span className="text-muted-foreground">{t("qualityReview.state.insufficient")}</span>}
                        <figcaption>{t(i?"qualityReview.nextStart":"qualityReview.thisEnd")}</figcaption>
                    </figure>)}
                </div>
            </details>}
        </>}
    </section>;
}

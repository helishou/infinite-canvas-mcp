import { resolveProductionSubtitles, productionSourceFps, cuesToSrt, type SubtitleSourceLine } from "@basketikun/canvas-agent/drama/production-subtitles";
import { subjectShotWindows } from "@basketikun/canvas-agent/drama/subject-assembly";

export type JianyingCaption = { text:string; startUs:number; durationUs:number };
export type ShotClipSpan = { startUs:number; durationUs:number; targetId?:string };
export type SubtitleSelection = { targetId:string; storageKey:string; sha256:string; durationMs:number };
type CalibrationCue = { text:string; shotId?:string; utteranceId?:string; storageKey?:string; calibrated?:boolean; startSeconds:number; endSeconds:number };
export type SubtitleCalibration = {
    version:number; sourceHash:string; tracks:Array<{timelineId:string;cues:CalibrationCue[]}>;
    /** Time reference must be explicit; legacy browser-only caches lack selected bytes. */
    selection?:SubtitleSelection[];
    timeBasis?:"assembled"|"authored_timeline_clip_local";
    [key:string]:unknown;
};
export type SubtitleLineReport = SubtitleSourceLine & { status:"timed"|"partial"|"unresolved"|"excluded"; cueCount:number; targetIds:string[] };
export type JianyingSubtitleReport = {
    sourceLines:number; matchedLines:number; timedLines:number; unresolvedLines:number; excludedLines:number;
    crossShotLines:number; cueCount:number; calibratedCues:number;
    calibration:"none"|"applied"|"rejected"; calibrationReason?:string;
    lines:SubtitleLineReport[];
};
export type SubtitlePlan = {captions:JianyingCaption[]; byClip:Record<string,JianyingCaption[]>; report:JianyingSubtitleReport; warnings:string[]};
export type SubtitleMediaSegment = {
    id?:string; shotIds:string[]; resultStorageKey?:string;
    media?:{storageKey?:string;sha256?:string|null;archivedSha256?:string|null}|null;
};
export type SubtitleMediaItem = { included:boolean; durationMs:number; durationEstimated?:boolean; stale?:boolean };
type Layout = {
    spans:Map<string,ShotClipSpan>;
    allShotTargets:Map<string,string[]>;
    offsets:Map<string,{startUs:number;durationUs:number;authoredStart:number|null;storageKey:string}>;
    selection:SubtitleSelection[];
    exactSelection:boolean;
    totalUs:number;
};
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
const usableHash=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);

export function subtitleDeliveryLayout(source:unknown, segments:readonly SubtitleMediaSegment[], items:readonly SubtitleMediaItem[]):Layout {
    const windows=subjectShotWindows(record(source)), fps=productionSourceFps(source);
    const spans=new Map<string,ShotClipSpan>(), allShotTargets=new Map<string,string[]>(), offsets=new Map<string,{startUs:number;durationUs:number;authoredStart:number|null;storageKey:string}>();
    const selection:SubtitleSelection[]=[];
    let cursorUs=0, exactSelection=segments.length===items.length;
    const seenTargets=new Set<string>();
    for (const [index,seg] of segments.entries()) {
        const item=items[index], targetId=String(seg.id||"")||`__index:${index}`;
        for (const shotId of seg.shotIds) {
            const targets=allShotTargets.get(shotId)||[];
            targets.push(targetId);allShotTargets.set(shotId,targets);
        }
        if (!item?.included) {exactSelection=false;continue;}
        const durationUs=Math.round(Number(item.durationMs)*1000);
        if (!Number.isFinite(durationUs)||durationUs<=0) {exactSelection=false;continue;}
        const key=String(seg.resultStorageKey||seg.media?.storageKey||"");
        if (!seg.id||!key||!usableHash(seg.media?.sha256)||(seg.media?.archivedSha256!==undefined&&seg.media.archivedSha256!==seg.media.sha256)||item.durationEstimated||seenTargets.has(targetId)) exactSelection=false;
        seenTargets.add(targetId);
        selection.push({targetId,storageKey:key,sha256:String(seg.media?.sha256||""),durationMs:item.durationMs});
        const first=windows.get(String(seg.shotIds[0]||""));
        offsets.set(targetId,{startUs:cursorUs,durationUs,authoredStart:first?first.startFrame/fps:null,storageKey:key});
        let offsetFrames=0, priorValid=true;
        for (const shotId of seg.shotIds) {
            const window=windows.get(String(shotId));
            const frames=window?window.endFrame-window.startFrame:0;
            if (!Number.isSafeInteger(frames)||frames<=0) {priorValid=false;continue;}
            const startUs=Math.round(offsetFrames/fps*1e6);
            offsetFrames+=frames;
            const endUs=Math.min(durationUs,Math.round(offsetFrames/fps*1e6));
            // An unknown preceding shot makes the following within-Clip offset unknown.
            if (priorValid&&endUs>startUs) spans.set(String(shotId),{startUs:cursorUs+startUs,durationUs:endUs-startUs,targetId});
        }
        cursorUs+=durationUs;
    }
    // A duplicate Shot cannot be attributed to multiple clips by last-write wins.
    for (const [shotId,targets] of allShotTargets) if (targets.length!==1) spans.delete(shotId);
    return {spans,allShotTargets,offsets,selection,exactSelection,totalUs:cursorUs};
}
function verifyCalibration(calibration:SubtitleCalibration|null|undefined, sourceHash:string, layout:Layout):string|undefined {
    if (!calibration) return;
    if (calibration.version!==1||!sourceHash||calibration.sourceHash!==sourceHash) return "字幕校准源稿版本不一致";
    if (!layout.exactSelection||!Array.isArray(calibration.selection)||calibration.selection.length!==layout.selection.length) return "校准缺少当前完整选片的字节及实测时长证据";
    if (!layout.selection.every((x,i)=>{
        const v=calibration.selection![i];
        return !!v&&x.targetId===v.targetId&&x.storageKey===v.storageKey&&x.sha256===v.sha256&&x.durationMs===v.durationMs&&usableHash(v.sha256);
    })) return "校准绑定的实际选片内容或顺序已变化";
    if (calibration.timeBasis!=="assembled"&&calibration.timeBasis!=="authored_timeline_clip_local") return "校准时间轴口径未知";
    if (!Array.isArray(calibration.tracks)) return "校准缺少可核验字幕条目";
}
const cueIdentity=(shotId:unknown,utteranceId:unknown,text:unknown)=>JSON.stringify([shotId,utteranceId,text]);

/** Use exact authored subtitle text and local Shot timing projected onto the
 * actual ordered media durations. The same result drives preflight, draft and SRT.
 * Calibration may only move an independently matched cue on the exact same take. */
export function planJianyingSubtitles(source:unknown, segments:readonly SubtitleMediaSegment[], items:readonly SubtitleMediaItem[], options:{captions?:boolean;sourceHash?:string;calibration?:SubtitleCalibration|null}={}):SubtitlePlan {
    const layout=subtitleDeliveryLayout(source,segments,items);
    return planFromLayout(source,layout,options.captions!==false,options.sourceHash||"",options.calibration);
}
function planFromLayout(source:unknown, layout:Layout, enabled:boolean, sourceHash:string, calibration?:SubtitleCalibration|null):SubtitlePlan {
    const resolved=resolveProductionSubtitles(source), warnings:string[]=[], captions:JianyingCaption[]=[], byClip:Record<string,JianyingCaption[]>=Object.create(null);
    const report:JianyingSubtitleReport={sourceLines:resolved.lines.length,matchedLines:0,timedLines:0,unresolvedLines:0,excludedLines:0,crossShotLines:0,cueCount:0,calibratedCues:0,calibration:"none",lines:[]};
    const windows=subjectShotWindows(record(source)), fps=productionSourceFps(source);
    const cuesByLine=new Map<string, typeof resolved.tracks[number]["cues"]>();
    for (const cue of resolved.tracks.flatMap(track=>track.cues)) {
        const id=resolved.cueLineId.get(cue);
        if (!id) continue;
        const list=cuesByLine.get(id)||[];list.push(cue);cuesByLine.set(id,list);
    }
    const rejected=enabled?verifyCalibration(calibration,sourceHash,layout):undefined;
    if (rejected) {
        report.calibration="rejected";report.calibrationReason=rejected;warnings.push(rejected+"，按原文已知时窗导出");
    }
    const calibrationByIdentity=new Map<string,CalibrationCue[]>();
    if (enabled&&!rejected&&calibration) for (const track of calibration.tracks) if (Array.isArray(track?.cues)) for (const cue of track.cues) {
        if (!cue||cue.calibrated!==true||typeof cue.shotId!=="string"||typeof cue.utteranceId!=="string") continue;
        const key=cueIdentity(cue.shotId,cue.utteranceId,cue.text), rows=calibrationByIdentity.get(key)||[];
        rows.push(cue);calibrationByIdentity.set(key,rows);
    }
    for (const line of resolved.lines) {
        const cues=cuesByLine.get(line.id)||[], shotIds=[...new Set([line.shotId,...cues.map(c=>c.shotId)].filter(Boolean))];
        if (new Set(cues.map(c=>c.shotId)).size>1) report.crossShotLines++;
        const targetIds=[...new Set(shotIds.flatMap(id=>layout.allShotTargets.get(id)||[]))];
        const selected=shotIds.some(id=>(layout.allShotTargets.get(id)||[]).some(target=>layout.offsets.has(target)));
        const excluded=!enabled||(!selected&&targetIds.length>0);
        const item:SubtitleLineReport={...line,targetIds,cueCount:0,status:excluded?"excluded":"unresolved"};
        let clippedOrMissing=false;
        if (!excluded) for (const cue of cues) {
            const span=layout.spans.get(cue.shotId), window=windows.get(cue.shotId);
            if (!span||!window) {clippedOrMissing=true; continue;}
            const clip=span.targetId?layout.offsets.get(span.targetId):undefined;
            const offset=window.startFrame;
            const a=span.startUs+Math.round((cue.startFrame-offset)/fps*1e6);
            const b=span.startUs+Math.round((cue.endFrame-offset)/fps*1e6);
            let startUs=a,endUs=Math.min(b,span.startUs+span.durationUs,layout.totalUs);
            let calibrated=false;
            const matches=calibrationByIdentity.get(cueIdentity(cue.shotId,cue.utteranceId,cue.text))||[];
            const known=matches.length===1?matches[0]:undefined;
            if (known&&clip&&known.storageKey===clip.storageKey&&Number.isFinite(known.startSeconds)&&Number.isFinite(known.endSeconds)) {
                const relative=calibration!.timeBasis==="authored_timeline_clip_local";
                const cStart=relative&&clip.authoredStart!==null?clip.startUs+Math.round((known.startSeconds-clip.authoredStart)*1e6):relative?NaN:Math.round(known.startSeconds*1e6);
                const cEnd=relative&&clip.authoredStart!==null?clip.startUs+Math.round((known.endSeconds-clip.authoredStart)*1e6):relative?NaN:Math.round(known.endSeconds*1e6);
                if (Number.isFinite(cStart)&&Number.isFinite(cEnd)&&cStart>=clip.startUs&&cEnd<=clip.startUs+clip.durationUs&&cEnd>cStart) {
                    startUs=cStart;endUs=cEnd;calibrated=true;report.calibratedCues++;
                }
            }
            if (!calibrated&&endUs<b) clippedOrMissing=true;
            if (!(startUs>=0&&endUs<=layout.totalUs&&endUs>startUs)) {clippedOrMissing=true;continue;}
            const caption={text:cue.text,startUs,durationUs:endUs-startUs};
            captions.push(caption);item.cueCount++;
            if (span.targetId&&clip) (byClip[span.targetId]??=[]).push({...caption,startUs:startUs-clip.startUs});
        }
        if (excluded) { report.excludedLines++;item.reason=enabled?"segment_not_included":"captions_disabled"; }
        else if (item.cueCount===cues.length&&item.cueCount>0&&!clippedOrMissing&&!line.reason) {
            item.status="timed";report.timedLines++;
        } else {
            item.status=item.cueCount?"partial":"unresolved";report.unresolvedLines++;
            item.reason=item.reason|| (clippedOrMissing?"actual_media_window_short_or_unavailable":"no_verified_timing");
        }
        if (line.matched) report.matchedLines++;
        report.lines.push(item);
    }
    const ordered=(a:JianyingCaption,b:JianyingCaption)=>a.startUs-b.startUs||a.durationUs-b.durationUs||a.text.localeCompare(b.text);
    captions.sort(ordered);Object.values(byClip).forEach(xs=>xs.sort(ordered));report.cueCount=captions.length;
    if (report.calibratedCues>0) report.calibration="applied";
    if (enabled&&!rejected&&calibration&&!report.calibratedCues) {report.calibration="rejected";report.calibrationReason="校准没有与正式对白及当前实际选片唯一匹配的时窗";warnings.push(report.calibrationReason+"，保留已知原文时窗");}
    if (enabled&&report.unresolvedLines>0) warnings.push(`${report.unresolvedLines} 条对白缺少可唯一核验的完整字幕时窗；请查看待核对清单（不会编造时间或台词）`);
    if (enabled&&report.excludedLines>0) warnings.push(`${report.excludedLines} 条对白属于未纳入的视频段，本次不导出字幕`);
    if (enabled&&report.cueCount>report.calibratedCues) warnings.push("未校准的台词字幕按分镜时窗估算，不是语音识别；导入后请核对字幕时间");
    return {captions,byClip,report,warnings};
}


/** Map source text onto exactly the durations passed to the final assembly.
 * Do not stretch words, repeat shots, or expose an old final's subtitles when
 * the new selected media lacks a valid formal target or time mapping. */
export function selectedFinalSubtitleSrt(source:unknown,clips:readonly {targetId:string;storageKey:string;duration:number}[]):string {
    const src=record(source);
    const formal=Array.isArray(src.segments)?src.segments.map(record):[];
    if (!formal.length||formal.length!==clips.length||new Set(clips.map(c=>c.targetId)).size!==clips.length
        ||clips.some((clip,index)=>formal[index].id!==clip.targetId||!Array.isArray(formal[index].shot_ids)
            ||!Number.isFinite(clip.duration)||clip.duration<=0)) return "";
    const segments=clips.map((clip,index)=>({id:clip.targetId,shotIds:(formal[index].shot_ids as unknown[]).map(String),resultStorageKey:clip.storageKey}));
    const items=clips.map(clip=>({included:true,durationMs:clip.duration*1000}));
    const plan=planJianyingSubtitles(source,segments,items,{captions:true});
    return cuesToSrt(plan.captions.map(c=>({text:c.text,startSeconds:c.startUs/1e6,endSeconds:(c.startUs+c.durationUs)/1e6})));
}

// Compatibility helper used by existing isolated algorithms/tests. Callers that
// do not provide full selected media proof cannot apply calibration here.
export function buildJianyingCaptions(source:unknown,spans:Map<string,ShotClipSpan>,_calibration:SubtitleCalibration|null,totalUs:number):JianyingCaption[] {
    const allShotTargets=new Map<string,string[]>(), offsets:Layout["offsets"]=new Map();
    const normalized=new Map<string,ShotClipSpan>();
    for (const [shotId,span] of spans) {
        const id=span.targetId||shotId;
        allShotTargets.set(shotId,[id]);
        offsets.set(id,{startUs:span.startUs,durationUs:span.durationUs,authoredStart:null,storageKey:""});
        normalized.set(shotId,{...span,targetId:id});
    }
    return planFromLayout(source,{spans:normalized,allShotTargets,offsets,selection:[],exactSelection:false,totalUs},true,"",null).captions;
}

const csv=(v:unknown)=>{
    const text=String(v??"");
    return '"'+(/^[=+\-@\t\r]/.test(text)?"'"+text:text).replace(/"/g,'""')+'"';
};
export function subtitleIssueCsv(report:JianyingSubtitleReport):string {
    return "line_id,shot_id,utterance_id,speaker,text,status,reason,target_ids\r\n"+report.lines.filter(line=>line.status!=="timed").map(line=>
        [line.id,line.shotId,line.utteranceId,line.speaker,line.text,line.status,line.reason,line.targetIds.join("|")].map(csv).join(",")).join("\r\n")+"\r\n";
}

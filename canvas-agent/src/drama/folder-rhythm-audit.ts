import {AverageShotSeconds,BoundsMs,DialogueCustom,dialogueRuleFor,customDialogueRule,Normalized,segmentLimits,ShotTarget,SpokenMs,MaxClipMs,type StoryboardSettings,type DurationOptions} from "./pacing.js";
import {renderFolderPromptTiming,structuredFolderPromptMarker} from "./folder-prompt-timing.js";
import type {FolderProject} from "./folder-project.js";

type Row=Record<string,unknown>;
export type RhythmShot=Row&{id:string;duration:number};
export type RhythmClip={id:string;shotIds:readonly string[]};
export type RhythmAuditOptions={
    settings?:Partial<StoryboardSettings>;
    targetEpisodeSeconds?:number;
    modelDurationOptions?:DurationOptions;
    clipIds?:readonly string[];
};
type RhythmFinding={code:string;severity:"error"|"warning"|"info"|"unknown";clipId?:string;shotId?:string;utteranceId?:string;message:string};
const record=(value:unknown):Row=>value&&typeof value==="object"&&!Array.isArray(value)?value as Row:{};
const rows=(value:unknown):Row[]=>Array.isArray(value)?value.map(record):[];
const round=(n:number)=>Math.round(n*100)/100;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const finite=(n:unknown):n is number=>typeof n==="number"&&Number.isFinite(n);

/** Audit actual formal shot/Clip timings; never redistribute seconds,
 * split dialogue, rewrite a prompt, infer unverifiable audio or submit media. */
export function auditStoryboardRhythm(input:{shots:readonly RhythmShot[];clips:readonly RhythmClip[];fps?:number;utterances?:readonly Row[]},options:RhythmAuditOptions={}){
    const settings=Normalized({Pacing:"standard",Dialogue:"standard",SegmentMode:"range",SegmentMinSeconds:8,SegmentMaxSeconds:15,...options.settings});
    const [shotMinMs,shotMaxMs]=BoundsMs(settings.Pacing),targetAverageSeconds=AverageShotSeconds(settings.Pacing);
    const dialogue=settings.Dialogue===DialogueCustom?customDialogueRule({speechRate:settings.SpeechRate,lineSeconds:settings.LineSeconds,lineMaxRunes:settings.LineMaxRunes,linePauseMs:settings.LinePauseMs}):dialogueRuleFor(settings.Dialogue);
    const limits=segmentLimits(settings,options.modelDurationOptions??{Values:[],Min:4,Max:15,Step:1});
    const findings:RhythmFinding[]=[];
    const find=(code:string,severity:RhythmFinding["severity"],message:string,where:Pick<RhythmFinding,"clipId"|"shotId"|"utteranceId">={})=>findings.push({code,severity,message,...where});
    const shots=new Map<string,RhythmShot>(),owners=new Map<string,string>(),aliases=new Map<string,string>();
    const duplicateAliases=new Set<string>();
    for(const shot of input.shots){
        if(shots.has(shot.id))find("DUPLICATE_SHOT","error","Duplicate formal Shot identity",{shotId:shot.id});
        shots.set(shot.id,shot);
        for(const alias of [shot.id,shot.legacyShotId].filter((v):v is string=>typeof v==="string")){
            if(aliases.has(alias)&&aliases.get(alias)!==shot.id)duplicateAliases.add(alias);
            aliases.set(alias,shot.id);
        }
    }
    for(const alias of duplicateAliases)aliases.delete(alias);
    const requested=options.clipIds?new Set(options.clipIds):null;
    if(requested&&(requested.size!==options.clipIds!.length||[...requested].some(id=>!input.clips.some(c=>c.id===id))))throw Error("Unknown or duplicate Clip rhythm target");
    const selectedClips=input.clips.filter(c=>!requested||requested.has(c.id)),clipIds=new Set<string>();
    const selectedShots=new Set(selectedClips.flatMap(c=>[...c.shotIds]));
    const countScope=(id:string)=>!requested||selectedShots.has(id);
    const clipRows=[] as {clipId:string;shotCount:number;seconds:number|null}[];
    let minShotSeconds=Infinity,maxShotSeconds=0,totalSeconds=0,validShots=0,shortShots=0,longShots=0;
    for(const shot of input.shots){
        if(!countScope(shot.id))continue;
        if(!finite(shot.duration)||shot.duration<=0){find("SHOT_DURATION_INVALID","error","Shot duration must be finite and positive",{shotId:shot.id});continue;}
        if(shot.duration*1000>MaxClipMs+1e-6)find("SHOT_DURATION_EXCEEDS_CLIP_LIMIT","error","Shot exceeds hard 15s generation limit",{shotId:shot.id});
        totalSeconds+=shot.duration;validShots++;
        minShotSeconds=Math.min(minShotSeconds,shot.duration);maxShotSeconds=Math.max(maxShotSeconds,shot.duration);
        if(shot.duration*1000<shotMinMs-1e-6){shortShots++;find("SHOT_SHORTER_THAN_PACING","warning","Shot is shorter than the effective pacing range",{shotId:shot.id});}
        if(shot.duration*1000>shotMaxMs+1e-6){longShots++;find("SHOT_LONGER_THAN_PACING","warning","Shot is longer than the effective pacing range",{shotId:shot.id});}
    }
    for(const clip of input.clips){
        const inScope=!requested||requested.has(clip.id);
        if(clipIds.has(clip.id)&&inScope)find("DUPLICATE_CLIP","error","Duplicate formal Clip identity",{clipId:clip.id});
        clipIds.add(clip.id);
        let seconds=0,invalid=false;
        if(!clip.shotIds.length){invalid=true;if(inScope)find("CLIP_EMPTY","error","Clip contains no formal shots",{clipId:clip.id});}
        for(const id of clip.shotIds){
            const shot=shots.get(id);
            if(!shot){invalid=true;if(inScope)find("CLIP_SHOT_MISSING","error","Clip references unknown Shot",{clipId:clip.id,shotId:id});continue;}
            if(owners.has(id)){invalid=true;if(inScope||countScope(id))find("CLIP_SHOT_DUPLICATE","error","Shot belongs to more than one Clip",{clipId:clip.id,shotId:id});}
            owners.set(id,clip.id);
            if(!finite(shot.duration)||shot.duration<=0)invalid=true;
            else seconds+=shot.duration;
        }
        if(!inScope)continue;
        if(!invalid){
            if(seconds*1000>MaxClipMs+1e-6)find("CLIP_DURATION_EXCEEDS_LIMIT","error","Clip exceeds hard 15s generation limit",{clipId:clip.id});
            if(seconds*1000<limits.MinMs-1e-6||(limits.MaxMs>0&&seconds*1000>limits.MaxMs+1e-6))
                find("CLIP_DURATION_OUTSIDE_TARGET","warning","Clip duration differs from the effective segmentation target",{clipId:clip.id});
        }
        clipRows.push({clipId:clip.id,shotCount:clip.shotIds.length,seconds:invalid?null:round(seconds)});
    }
    for(const shot of input.shots)if(countScope(shot.id)&&!owners.has(shot.id))find("SHOT_UNASSIGNED","error","Formal Shot is not assigned to any Clip",{shotId:shot.id});
    for(const f of findings)if(f.shotId&&!f.clipId&&owners.has(f.shotId))f.clipId=owners.get(f.shotId);

    // Migrated folder shots can repeat the same formal utterance record.
    // Count it once by stable ID, never infer it from arbitrary prose.
    const utterances=new Map<string,Row>(),conflicts=new Set<string>();
    for(const u of [...(input.utterances??[]),...input.shots.flatMap(s=>rows(s.subtitleUtterances))]){
        if(typeof u.id!=="string"||!u.id){find("UTTERANCE_ID_INVALID","error","Formal utterance has no stable identity");continue;}
        const previous=utterances.get(u.id);
        if(previous&&!same(previous,u))conflicts.add(u.id);
        else utterances.set(u.id,u);
    }
    const fps=finite(input.fps)&&input.fps>0?input.fps:undefined;
    const positions=new Map<string,{start:number;end:number}>();
    let cursor=0;
    for(const shot of input.shots){
        if(!finite(shot.duration)||shot.duration<=0)continue;
        const duration=shot.duration*(fps??1);
        positions.set(shot.id,{start:cursor,end:cursor+duration});cursor+=duration;
    }
    let utteranceCount=0,utteranceEstimatedSeconds=0,timedUtteranceCount=0,untimedShotCount=0,spokenOverBudget=0;
    for(const shot of input.shots){
        if(!countScope(shot.id))continue;
        if(!rows(shot.subtitleUtterances).length&&(typeof shot.dialogue==="string"||Array.isArray(shot.dialogues)||Array.isArray(shot.dialogue)))untimedShotCount++;
    }
    for(const [id,u] of utterances){
        const start=record(u.start),end=record(u.end);
        const a=typeof start.shotId==="string"?aliases.get(start.shotId):undefined,b=typeof end.shotId==="string"?aliases.get(end.shotId):undefined;
        if(requested&&!((a&&countScope(a))||(b&&countScope(b))))continue;
        utteranceCount++;
        const where={utteranceId:id,...(a?{shotId:a,clipId:owners.get(a)}:{})};
        if(conflicts.has(id)){find("UTTERANCE_CONFLICT","error","Conflicting duplicate formal utterance records",where);continue;}
        if(typeof u.text!=="string"||!u.text.trim()){find("UTTERANCE_TEXT_EMPTY","error","Formal utterance text is empty",where);continue;}
        const estimate=SpokenMs(u.text,dialogue);utteranceEstimatedSeconds+=estimate/1000;
        if(Array.from(u.text.trim()).length>dialogue.maxRunes)find("UTTERANCE_OVER_LINE_TARGET","warning","Dialogue exceeds effective per-line character target",where);
        if(!a||!b){find("UTTERANCE_SHOT_UNRESOLVED","error","Formal utterance start/end Shot identity cannot be resolved",where);continue;}
        if(!fps){find("UTTERANCE_FPS_UNKNOWN","unknown","Formal frame timing cannot be verified without an effective FPS",where);continue;}
        const p=positions.get(a),q=positions.get(b),first=start.localFrame,last=end.localFrame;
        if(!p||!q||!finite(first)||!finite(last)||!Number.isInteger(first)||!Number.isInteger(last)||first<0||last<=0||
            first>=p.end-p.start+1e-6||last>q.end-q.start+1e-6||p.start+first>=q.start+last){
            find("UTTERANCE_TIMING_INVALID","error","Formal utterance frame interval is outside its Shot window or reverses time",where);continue;
        }
        timedUtteranceCount++;
        const availableMs=(q.start+last-p.start-first)*1000/fps;
        if(estimate>availableMs+1e-6){spokenOverBudget++;find("UTTERANCE_SPEECH_OVER_BUDGET","warning","Estimated speech and pause exceed the authored utterance interval; review pacing",where);}
    }
    const validDurations=input.shots.filter(s=>countScope(s.id)&&finite(s.duration)&&s.duration>0).map(s=>s.duration).sort((a,b)=>a-b);
    const median=validDurations.length?((validDurations[Math.floor((validDurations.length-1)/2)]+validDurations[Math.floor(validDurations.length/2)])/2):null;
    const p90=validDurations.length?validDurations[Math.ceil(validDurations.length*.9)-1]:null;
    const average=validShots?totalSeconds/validShots:null;
    const targetEpisodeSeconds=finite(options.targetEpisodeSeconds)&&options.targetEpisodeSeconds>0?options.targetEpisodeSeconds:totalSeconds;
    const deviation=average===null?null:round((average/targetAverageSeconds-1)*100);
    return {settings,scope:requested?"clips":"episode",metrics:{shotCount:validShots,clipCount:selectedClips.length,totalSeconds:round(totalSeconds),averageShotSeconds:average===null?null:round(average),
        targetAverageSeconds,targetShotCount:ShotTarget(targetEpisodeSeconds,settings.Pacing),averageDeviationPercent:deviation,
        minShotSeconds:validShots?round(minShotSeconds):null,maxShotSeconds:validShots?round(maxShotSeconds):null,medianShotSeconds:median===null?null:round(median),p90ShotSeconds:p90===null?null:round(p90),singleShotClips:clipRows.filter(c=>c.shotCount===1).length,shortShots,longShots,
        utteranceCount,timedUtteranceCount,untimedShotCount,spokenOverBudget,utteranceEstimatedSeconds:round(utteranceEstimatedSeconds)},
        clips:clipRows,findings,qualityVerified:false as const,mediaSubmitted:false as const};
}

export function auditFolderRhythm(project:FolderProject,episodeId:string,options:RhythmAuditOptions={}){
    const ep=project.episodes[episodeId];if(!ep)throw Error("Unknown folder episode "+episodeId);
    const scenes=ep.scenes.map(id=>ep.sceneRecords[id]);
    const fps=ep.fps_num!==undefined?ep.fps_num/(ep.fps_den??1):undefined;
    const audit=auditStoryboardRhythm({shots:scenes.flatMap(s=>s.shots),clips:scenes.flatMap(s=>s.clips),fps},options);
    const promptStates=audit.clips.map(({clipId})=>{
        const source=ep.prompts[clipId];
        if(typeof source!=="string"||!source.trim()){
            audit.findings.push({code:"PROMPT_MISSING",severity:"error",clipId,message:"Formal Clip lacks nonempty prompt"});
            return {clipId,structure:"missing" as const};
        }
        if(!source.startsWith(structuredFolderPromptMarker))return {clipId,structure:"legacy-unknown" as const};
        try{
            const timing=renderFolderPromptTiming(project,episodeId,clipId,source);
            for(const warning of timing.warnings)audit.findings.push({code:"PROMPT_COMPILER_PACING_WARNING",severity:"warning",clipId,message:warning});
            return {clipId,structure:"structured" as const};
        }catch(error){
            audit.findings.push({code:"PROMPT_STRUCTURE_INVALID",severity:"error",clipId,message:error instanceof Error?error.message:String(error)});
            return {clipId,structure:"invalid" as const};
        }
    });
    return {...audit,episodeId,promptStates};
}

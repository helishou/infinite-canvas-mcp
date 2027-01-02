import { z } from "zod";
import {resolveDirectingRules} from "./directing-rules.js";
import { SpokenMs, dialogueRules, DialogueDense } from "./pacing.js";
import type { FolderProject, FolderShot } from "./folder-project.js";
import { folderIdSchema } from "./folder-id.js";

/** Opt-in authored contract. Legacy Markdown, including authored timings, is
 * passed through byte-for-byte. No inference or heuristic conversion. */
export const structuredFolderPromptMarker = "<!-- canvas:structured-prompt:v1 -->";
const structured = z.object({
    header:z.string(),
    shots:z.array(z.object({shotId:folderIdSchema,text:z.string().min(1)}).strict()).min(1),
    footer:z.string(),
    crossShotDialogue:z.array(z.object({
        utteranceId:z.string().trim().min(1),
        speaker:z.string().trim().regex(/^[^<>\r\n]+$/),
        speakerSubjectId:z.string().trim().min(1).optional(),
        language:z.string().regex(/^[A-Za-z -]+$/).default("Chinese"),
        sourceText:z.string().min(1).optional(),
        startMs:z.number().int().nonnegative().optional(),
        endMs:z.number().int().positive().optional(),
        kind:z.enum(["dialogue","narration","inner","system"]).optional(),
        parts:z.array(z.object({
            shotId:z.string().min(1),
            text:z.string().optional(),
            range:z.tuple([z.number().int().nonnegative(),z.number().int().positive()]).optional(),
            listener:z.string().trim().regex(/^[^<>\r\n]+$/).optional(),
            offscreen:z.boolean().optional(),
        }).strict()).min(1),
    }).strict()).optional(),
}).strict();
const seconds = (ms:number)=>String(ms/1000);

export type SpeechShot=Pick<FolderShot,"id"|"duration"> & Record<string,unknown>;
export type SpeechEvent={
    id:string; shotId:string; speaker:string; speakerSubjectId?:string; sourceText:string;
    textStart:number; textEnd:number; words:string; begin:number; end:number;
    timed:boolean; text:string;
};
const rows=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.filter(v=>v&&typeof v==="object"):[];
export function parseFolderPrompt(source:string){
    if(!source.startsWith(structuredFolderPromptMarker))return;
    if(!/^<!-- canvas:structured-prompt:v1 -->\r?\n/.test(source))throw Error("Structured prompt requires the exact version marker followed by JSON");
    return structured.parse(JSON.parse(source.slice(source.indexOf("\n")+1)));
}

// The speaker map lives for one generation request. Resolve all time windows
// before numbering voices, even when the author listed replies out of order.
export function resolveFolderSpeech(prompt:z.infer<typeof structured>,shots:SpeechShot[],fps:number,rule=dialogueRules[DialogueDense]){
    const events:SpeechEvent[]=[],warnings:string[]=[];
    if(!prompt.crossShotDialogue?.length)return {events,warnings};
    const ids=new Set<string>(),voices=new Map<string,number>(),names=new Map<string,string>();
    const records=shots.flatMap(s=>rows(s.subtitleUtterances));
    const positions=new Map(shots.map((shot,i)=>[shot.id,i]));
    if(shots.length!==prompt.shots.length||shots.some((s,i)=>s.id!==prompt.shots[i].shotId))throw Error("Speech requires the formal Clip shot order");
    if([prompt.header,...prompt.shots.map(s=>s.text),prompt.footer].some(s=>/<\/?(?:d\b|scenetrans|cutoff)|\(S\d+\)/i.test(s)))
        throw Error("Cross-shot dialogue: duplicate dialogue or manual voice markers; put all spoken lines in crossShotDialogue");
    const prepared=prompt.crossShotDialogue.map(line=>{
        const {utteranceId:id,parts}=line;
        const error=(reason:string)=>new Error("Cross-shot dialogue "+id+": "+reason);
        if(ids.has(id))throw error("duplicate ID");
        ids.add(id);
        const first=positions.get(parts[0].shotId),formal=records.filter(u=>u.id===id);
        if(first===undefined||parts.some((p,i)=>shots[first+i]?.id!==p.shotId))throw error("use consecutive shots in one Clip, in order");
        const last=first+parts.length-1;
        const local=rows(shots[first].dialogues);
        const localLine=local.find(d=>d.utteranceId===id||d.id===id);
        const sourceText=formal[0]?.text??localLine?.text??line.sourceText;
        if(localLine&&localLine.speaker!==line.speaker)throw error("formal speaker differs");
        if(typeof sourceText!=="string"||!sourceText.trim()||/<\/?(?:d\b|scenetrans|cutoff)/i.test(sourceText)||
            (line.sourceText!==undefined&&sourceText!==line.sourceText))throw error("missing or stale original line");
        if(rows(shots[first].subtitleUtterances).length&&!formal.length)throw error("unknown formal utterance");
        if(!formal.length&&local.length&&!local.some(d=>d.text===sourceText&&d.speaker===line.speaker&&(!(d.utteranceId??d.id)||(d.utteranceId??d.id)===id)))throw error("speaker or text differs from opening shot dialogue");
        let from=(line.startMs??0)/1000,to=line.endMs===undefined?shots[last].duration:line.endMs/1000;
        let subject=line.speakerSubjectId;
        for(const u of formal){
            const a=u.start as Record<string,unknown>|undefined,b=u.end as Record<string,unknown>|undefined;
            if(u.text!==sourceText||(u.speakerName&&u.speakerName!==line.speaker)||
                (u.speakerSubjectId&&subject&&u.speakerSubjectId!==subject)||
                !a?.shotId||!b?.shotId||![shots[first].id,shots[first].legacyShotId].includes(a.shotId)||
                ![shots[last].id,shots[last].legacyShotId].includes(b.shotId))throw error("formal text, speaker or shot range differs");
            if(typeof u.speakerSubjectId==="string")subject=u.speakerSubjectId;
            if(!(fps>0&&Number.isFinite(fps))||!Number.isInteger(a.localFrame)||!Number.isInteger(b.localFrame))throw error("invalid formal speech window");
            const start=Number(a.localFrame)/fps,end=Number(b.localFrame)/fps;
            if((u!==formal[0]&&(start!==from||end!==to))||
               (line.startMs!==undefined&&Math.round(start*1000)!==line.startMs)||
               (line.endMs!==undefined&&Math.round(end*1000)!==line.endMs))throw error("conflicting formal timings");
            from=start;to=end;
        }
        if(from<0||from>=shots[first].duration||to<=0||to>shots[last].duration+1e-6||(first===last&&from>=to))
            throw error("invalid speech window");
        return {line,first,last,from,to,subject,sourceText,error,timed:!!formal.length||(line.startMs!==undefined&&line.endMs!==undefined)};
    }).sort((a,b)=>a.first-b.first||a.from-b.from);
    for(const record of records){
        if(typeof record.id==="string"&&!ids.has(record.id))throw Error("Missing formal utterance: "+record.id);
    }
    const ends=new Map<string,number>();
    for(const {line,first,last,from,to,subject,sourceText,error,timed} of prepared){
        const identity=subject?"id:"+subject:"name:"+line.speaker;
        if(names.has(identity)&&names.get(identity)!==line.speaker)throw error("one speaker identity has conflicting names");
        names.set(identity,line.speaker);
        if(!voices.has(identity))voices.set(identity,voices.size+1);
        const chars=Array.from(sourceText);
        let cursor=0,totalMs=0;
        for(const [i,part] of line.parts.entries()){
            const at=first+i,begin=i===0?from:0,end=at===last?to:shots[at].duration;
            if(begin+1e-6<(ends.get(part.shotId)??0))throw error("overlapping speech in "+part.shotId);
            ends.set(part.shotId,end);
            const [left,right]=part.range??[cursor,cursor+Array.from(part.text??"").length];
            const words=chars.slice(left,right).join("");
            if((part.range&&part.text!==undefined)||left!==cursor||right>chars.length||!words.trim()||
                (!part.range&&part.text!==words))throw error("parts do not reproduce the exact original line");
            cursor=right;
            const content=(i?"<scenetrans>":"")+words+(at===last?"":"<scenetrans>");
            const voiceover=line.kind&&line.kind!=="dialogue";
            const delivery=line.kind==="inner"?"speaks in an internal monologue":
                line.kind==="system"?"speaks as the off-screen system voice":
                line.kind==="narration"?"says in an off-screen voiceover":part.offscreen?"speaks off screen":"speaks";
            const windowMs=(end-begin)*1000;
            totalMs+=windowMs;
            // One shared breath budget. A camera cut is not a second pause.
            if(SpokenMs(words,rule)-rule.pauseMs>windowMs+1e-6)
                warnings.push("Shot "+part.shotId+": cross-shot speech may exceed its window; review the cut and tail audio.");
            const text=`From ${begin.toFixed(3)}s to ${end.toFixed(3)}s within this shot, ${line.speaker} (S${voices.get(identity)}) ${delivery}: <d>[${line.language}] ${content}</d>`+
                (first===last?"":" The same voice continues seamlessly across the cut.")+
                (part.listener?" "+part.listener+" listens with lips closed.":voiceover?" On-screen characters keep their lips closed.":part.offscreen?" The listener's lips remain closed.":"");
            events.push({id:line.utteranceId,shotId:part.shotId,speaker:line.speaker,speakerSubjectId:subject,sourceText,textStart:left,textEnd:right,words,begin,end,timed,text});
        }
        if(cursor!==chars.length)throw error("parts do not reproduce the exact original line");
        if(SpokenMs(sourceText,rule)>totalMs+1e-6)warnings.push("Utterance "+line.utteranceId+": estimated speech exceeds total window including tail pause.");
    }
    // A migrated dialogue row can be the opening whole line or the exact
    // words on this shot. Repeated rows need distinct matching occurrences.
    for(const shot of shots){
        const remaining=events.filter(e=>e.shotId===shot.id);
        for(const row of rows(shot.dialogues)){
            if(typeof row.text!=="string"||!row.text.trim())continue;
            const found=remaining.findIndex(e=>(e.words===row.text||e.textStart===0&&e.sourceText===row.text)&&
                e.speaker===row.speaker&&(!(row.utteranceId??row.id)||(row.utteranceId??row.id)===e.id));
            if(found<0)throw Error("Missing formal dialogue in "+shot.id);
            remaining.splice(found,1);
        }
    }
    return {events,warnings};
}
export function renderFolderPromptTiming(project:FolderProject,episodeId:string,clipId:string,source:string) {
    const authored=parseFolderPrompt(source);
    if(!authored)return {text:source,warnings:[] as string[]};
    const episode=project.episodes[episodeId],scene=episode&&Object.values(episode.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId)),clip=scene?.clips.find(c=>c.id===clipId);
    if(!scene||!clip||authored.shots.length!==clip.shotIds.length||authored.shots.some((s,i)=>s.shotId!==clip.shotIds[i]))throw Error("Structured prompt shot IDs and order must exactly match the formal Clip; review the affected blocks");
    let start=0,elapsed=0;
    const rule=authored.crossShotDialogue?.length?resolveDirectingRules(project.project.directingRules,episode.directingRules).dialogue:undefined;
    const {events,warnings}=resolveFolderSpeech(authored,clip.shotIds.map(id=>scene.shots.find(s=>s.id===id)!),(episode.fps_num??0)/(episode.fps_den??1),rule);
    const blocks=authored.shots.map((block,index)=>{
        const shot=scene.shots.find(s=>s.id===block.shotId)!;
        const exact=shot.duration*1000;
        elapsed+=exact;
        const duration=Math.round(elapsed)-start;
        if(!Number.isFinite(exact)||(!events.length&&Math.abs(exact-duration)>1e-6)||duration<=0||elapsed>15000+1e-6)throw Error("Structured prompt requires positive millisecond-aligned formal durations totaling at most 15 seconds");
        // Only explicit spoken wrappers count; stage directions are not speech.
        // This is a pacing warning, never evidence of actual spoken output.
        const spoken=[...block.text.matchAll(/<d(?:\s[^>]*)?>([\s\S]*?)<\/d>/giu)].map(m=>m[1].replace(/^\s*\[[^\]\r\n]{1,40}\]\s*/,""));
        const estimated=spoken.reduce((n,line)=>n+SpokenMs(line),0);
        if(estimated>duration)warnings.push(`Shot ${index+1} (${block.shotId}): authored dialogue estimated ${seconds(estimated)}s exceeds ${seconds(duration)}s; review speech rate, pauses and tail audio before generation.`);
        const lines=events.filter(event=>event.shotId===block.shotId).map(event=>event.text);
        const result=`[Shot ${index+1}] ${seconds(start)}–${seconds(start+duration)}s\n${block.text}`+(lines.length?"\n"+lines.join("\n"):"");
        start+=duration;return result;
    });
    return {text:[authored.header,...blocks,authored.footer].join("\n"),warnings};
}

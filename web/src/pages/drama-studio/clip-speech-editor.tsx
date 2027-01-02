import {useState} from "react";
import {useTranslation} from "react-i18next";
import {parseFolderPrompt,resolveFolderSpeech,structuredFolderPromptMarker} from "@basketikun/canvas-agent/drama/folder-prompt-timing";
import type {FolderSnapshot} from "@/services/folder-project-api";

type Episode=FolderSnapshot["episodes"][string];
type Prompt=NonNullable<ReturnType<typeof parseFolderPrompt>>;
type Line=NonNullable<Prompt["crossShotDialogue"]>[number];
const input="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-sm";
export function ClipSpeechEditor({episode,clipId,value,onChange}:{
    episode:Episode;clipId:string;value:string;onChange:(text:string)=>void;
}){
    const {t}=useTranslation();
    const [error,setError]=useState("");
    const [draft,setDraft]=useState<{base:string;line:Line;index:number}|null>(null);
    const scene=Object.values(episode.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId));
    const clip=scene?.clips.find(c=>c.id===clipId);
    if(!scene||!clip)return null;
    const shots=clip.shotIds.map(id=>scene.shots.find(s=>s.id===id)!);
    let prompt:Prompt|undefined;
    try{prompt=parseFolderPrompt(value);}catch{return <p role="alert">{t("clipSpeech.invalid")}</p>;}
    if(!prompt)return null;
    const lines=prompt.crossShotDialogue??[];
    const fps=(episode.fps_num??0)/(episode.fps_den??1);
    function apply(next:Line[]){
        if(!prompt)return;
        if(draft&&draft.base!==value){setError(t("clipSpeech.changed"));return;}
        try{
            const encoded=structuredFolderPromptMarker+"\n"+JSON.stringify({...prompt,crossShotDialogue:next},null,2);
            resolveFolderSpeech(parseFolderPrompt(encoded)!,shots,fps);
            onChange(encoded);setDraft(null);setError("");
        }catch(e){setError(e instanceof Error?e.message:String(e));}
    }
    const line=draft?.line;
    function update(change:Partial<Line>){
        if(draft)setDraft({...draft,line:{...draft.line,...change}});
        setError("");
    }
    const start=shots.findIndex(s=>s.id===line?.parts[0].shotId);
    const end=start+(line?.parts.length??0)-1;
    function span(a:number,b:number){
        update({parts:shots.slice(a,b+1).map(s=>line?.parts.find(p=>p.shotId===s.id)??{shotId:s.id,text:""})});
    }
    const formal=shots.flatMap(s=>Array.isArray(s.subtitleUtterances)?s.subtitleUtterances:[]).find(u=>u.id===line?.utteranceId);
    const local=shots.flatMap(s=>Array.isArray(s.dialogues)?s.dialogues:[]).find(d=>(d.utteranceId??d.id)===line?.utteranceId);
    const original=String(line?.sourceText??formal?.text??local?.text??"");
    const texts=line?.parts.map(p=>p.range?Array.from(String(original)).slice(...p.range).join(""):p.text??"")??[];
    function submit(){
        if(!line||!draft)return;
        const sourceText=texts.join("");
        const existing=shots[start]?.dialogues;
        if((formal||local||Array.isArray(existing)&&existing.length)&&original&&original!==sourceText){setError(t("clipSpeech.mismatch"));return;}
        let offset=0;
        const parts=line.parts.map((part,i)=>{
            const left=offset;offset+=Array.from(texts[i]).length;
            return {...part,text:undefined,range:[left,offset] as [number,number]};
        });
        const next=[...lines];
        next[draft.index]={...line,sourceText:line.sourceText===undefined?undefined:sourceText,parts};
        apply(next);
    }
    const label=(i:number)=>t("clipSpeech.shot",{n:i+1});
    const options=shots.map((s,i)=><option key={s.id} value={i}>{label(i)}</option>);
    return <details className="my-2 rounded-lg border border-border p-3 text-sm" data-clip-speech>
        <summary className="cursor-pointer font-medium">{t("clipSpeech.title",{n:lines.length})}</summary>
        {!draft&&<div className="mt-2 grid gap-2">
            {lines.map((item,i)=><button type="button" key={item.utteranceId} className="truncate text-left hover:underline"
                onClick={()=>setDraft({base:value,line:item,index:i})}>{item.speaker} · {item.parts.length} {t("clipSpeech.shots")} · {item.sourceText??item.utteranceId}</button>)}
            <button type="button" className={input} onClick={()=>setDraft({base:value,index:lines.length,line:{
                utteranceId:crypto.randomUUID(),speaker:"",language:"Chinese",sourceText:"",parts:[{shotId:shots[0].id,text:""}]
            }})}>{t("clipSpeech.add")}</button>
        </div>}
        {line&&<div className="mt-3 grid gap-3">
            <div className="flex flex-wrap gap-2">
                <input className={input} aria-label={t("clipSpeech.speaker")} placeholder={t("clipSpeech.speaker")} value={line.speaker} onChange={e=>update({speaker:e.target.value})}/>
                <select className={input} aria-label={t("clipSpeech.kind")} value={line.kind??"dialogue"} onChange={e=>update({kind:e.target.value as Line["kind"]})}>
                    {(["dialogue","narration","system","inner"] as const).map(k=><option key={k} value={k}>{t(("clipSpeech."+k) as "clipSpeech.dialogue")}</option>)}
                </select>
                <select className={input} aria-label={t("clipSpeech.first")} value={start} onChange={e=>span(+e.target.value,Math.max(end,+e.target.value))}>{options}</select>
                <span>→</span>
                <select className={input} aria-label={t("clipSpeech.last")} value={end} onChange={e=>span(Math.min(start,+e.target.value),+e.target.value)}>{options}</select>
            </div>
            <p className="text-muted-foreground">{original||t("clipSpeech.hint")}</p>
            {line.parts.map((part,i)=><div className="flex flex-wrap items-center gap-2" key={part.shotId}>
                {label(start+i)}
                <input className={input+" flex-1"} aria-label={label(start+i)} value={texts[i]} onChange={e=>update({parts:line.parts.map((p,j)=>j===i?{...p,range:undefined,text:e.target.value}:p)})}/>
                <input type="checkbox" checked={!!part.offscreen} aria-label={label(start+i)+t("clipSpeech.off")} onChange={e=>update({parts:line.parts.map((p,j)=>j===i?{...p,offscreen:e.target.checked}:p)})}/>{t("clipSpeech.off")}
            </div>)}
            <div className="flex flex-wrap items-center gap-2">
                {(["startMs","endMs"] as const).map(k=><label key={k}>{t(k==="startMs"?"clipSpeech.start":"clipSpeech.end")} <input className={input+" w-24"} type="number" min={0} value={line[k]??""} onChange={e=>update({[k]:e.target.value===""?undefined:e.target.valueAsNumber})}/></label>)}
            </div>
            <div className="flex gap-2">
                <button type="button" className={input} onClick={submit}>{t("clipSpeech.apply")}</button>
                <button type="button" onClick={()=>{setDraft(null);setError("");}}>{t("clipSpeech.cancel")}</button>
            </div>
        </div>}
        {error&&<p role="alert" className="mt-2 text-destructive">{error}</p>}
    </details>;
}

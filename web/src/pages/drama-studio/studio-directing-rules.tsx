import { useEffect, useState } from "react";
import { directingRulesSchema, resolveDirectingRules, type DirectingRules } from "@basketikun/canvas-agent/drama/directing-rules";
import { editEpisodeProduction, fetchEpisodeProduction, request } from "@/services/backend-api";
import type { FolderDraft, FolderSnapshot } from "@/services/folder-project-api";
import { useCanvasStore, type CanvasFolder } from "@/stores/canvas/use-canvas-store";
import type { StudioFolderState } from "./studio-project-source";

type Scope = "project" | "episode";
type RulesBasis = { rules: DirectingRules; version: string | number; file?: FolderDraft };
type RulesRead = { project: RulesBasis; episode?: RulesBasis; episodeUnavailable?: string };

const inputClass = "min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm";
const actionClass = "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const sourceLabel = { episode:"本集覆盖", project:"剧目规则", legacy:"旧配置", default:"本次评估默认" };
const fields = [
    ["pacing", "镜头节奏", [["rapid","极快"],["fast","快"],["standard","标准"],["relaxed","舒缓"],["slow","慢"]]],
    ["dialogueDensity", "对白密度", [["dense","密集"],["standard","标准"],["sparse","克制"],["custom","自定义"]]],
    ["segmentMode", "剧情段时长模式", [["auto","自动"],["fixed","固定"],["range","范围"]]],
    ["transitionMode", "转场", [["smart","智能"],["hard","硬切"],["fade","淡黑"],["flash","闪白"]]],
] as const;
const numbers = [
    ["episodeSeconds","单集目标（秒）",30,1200],
    ["transitionMs","转场（毫秒）",150,1500],
    ["performanceIntensity","表演强度",1,10],
    ["cameraDynamics","运镜动感",1,10],
] as const;
const hasRules=(rules:DirectingRules)=>Object.keys(rules).length>0;

export function folderRulesBasis(snapshot:FolderSnapshot,scope:Scope,episodeId:string|null):RulesBasis {
    const path=scope==="project"?"project.json":episodeId? `episodes/${episodeId}/episode.json`:"";
    const row=snapshot.files.find(file=>file.file===path);
    if(!row)throw Error("正式规则文件不存在");
    const value=JSON.parse(row.text);
    return {rules:directingRulesSchema.parse(value.directingRules??{}),version:row.sha256,
        file:{file:path,baseline:row.text,baselineHash:row.sha256,text:row.text}};
}
export function folderRulesDraft(basis:RulesBasis,rules:DirectingRules):FolderDraft {
    if(!basis.file)throw Error("缺少文件编辑基线");
    const validated=directingRulesSchema.parse(rules);
    const value=JSON.parse(basis.file.baseline);
    if(hasRules(validated))value.directingRules=validated;
    else delete value.directingRules;
    return {...basis.file,text:JSON.stringify(value,null,2)+"\n"};
}

type Props={dramaId:string|null;episodeId:string|null;folder?:StudioFolderState;onSaved?:()=>void|Promise<void>};
export function StudioDirectingRules(props:Props) {
    if(!props.dramaId)return null;
    const key=`${props.folder?.snapshot?.sessionId??(props.folder?"folder":"db")}:${props.dramaId}:${props.episodeId??""}`;
    return <RuleEditor key={key} {...props}/>;
}

function RuleEditor({dramaId,episodeId,folder,onSaved}:Props) {
    const [scope,setScope]=useState<Scope>("project");
    const [read,setRead]=useState<RulesRead>();
    const [draft,setDraft]=useState<DirectingRules>({});
    const [loading,setLoading]=useState(true);
    const [saving,setSaving]=useState(false);
    const [error,setError]=useState("");
    const [note,setNote]=useState("");
    const [reload,setReload]=useState(0);
    const snapshot=folder?.snapshot;
    // Refreshing folder snapshots must not overwrite a user's unsaved form or
    // substitute a fresh CAS baseline under their pending edits.
    useEffect(()=>{
        let stopped=false;
        setLoading(true);setError("");setRead(undefined);
        const load=async():Promise<RulesRead>=>{
            if(folder){
                if(!snapshot)throw Error("文件工程尚未打开");
                return {project:folderRulesBasis(snapshot,"project",episodeId),
                    ...(episodeId?{episode:folderRulesBasis(snapshot,"episode",episodeId)}:{})};
            }
            const response=await request<{directingRules?:DirectingRules|null;updatedAt:string}>("GET",`/drama/${encodeURIComponent(dramaId!)}/planning`);
            if(!response.updatedAt)throw Error("缺少剧目正式规则版本");
            const project={rules:directingRulesSchema.parse(response.directingRules??{}),version:response.updatedAt};
            if(!episodeId)return {project};
            try{
                const {production}=await fetchEpisodeProduction(episodeId);
                if(!production)return {project,episodeUnavailable:"当前集尚无正式制作稿"};
                return {project,episode:{rules:directingRulesSchema.parse(production.draft.settings.directingRules??{}),version:production.revision}};
            }catch(error){return {project,episodeUnavailable:error instanceof Error?error.message:String(error)};}
        };
        void load().then(value=>{if(stopped)return;setRead(value);const active=scope==="episode"&&!value.episode?"project":scope;setScope(active);setDraft(value[active]?.rules??{});})
            .catch(e=>{if(!stopped)setError(e instanceof Error?e.message:String(e));})
            .finally(()=>{if(!stopped)setLoading(false);});
        return ()=>{stopped=true;};
    },[reload,Boolean(snapshot),dramaId,episodeId]);
    const basis=read?.[scope];
    const valid=directingRulesSchema.safeParse(draft);
    const dirty=!!basis&&JSON.stringify(basis.rules)!==JSON.stringify(draft);
    const effective=read&&resolveDirectingRules(scope==="project"&&valid.success?valid.data:read.project.rules,
        scope==="episode"&&valid.success?valid.data:read.episode?.rules);
    function change<K extends keyof DirectingRules>(key:K,value:DirectingRules[K]) {
        setNote("");
        setDraft(previous=>{const next={...previous};if(value===undefined)delete next[key];else next[key]=value;return next;});
    }
    const save=async()=>{
        if(!basis||!read||!valid.success||!dirty||saving)return;
        setSaving(true);setError("");setNote("");
        try{
            let next:RulesBasis;
            if(folder){
                const updated=await folder.saveFile(folderRulesDraft(basis,valid.data));
                next=folderRulesBasis(updated,scope,episodeId);
            }else if(scope==="project"){
                const path=`/drama/${encodeURIComponent(dramaId!)}/planning`;
                await request("PATCH",path,{expectedUpdatedAt:basis.version,directingRules:hasRules(valid.data)?valid.data:null});
                const updated=await request<{directingRules?:DirectingRules|null;updatedAt:string}>("GET",path);
                next={rules:directingRulesSchema.parse(updated.directingRules??{}),version:updated.updatedAt};
                // A confirmed formal readback, not a local write or speculative update.
                try {
                    const {drama}=await request<{drama:CanvasFolder}>("GET",`/drama/projects/${encodeURIComponent(dramaId!)}`);
                    if(drama.id===dramaId)useCanvasStore.setState(state=>({folders:state.folders.map(f=>f.id===drama.id?drama:f)}));
                }catch{/* Saved rule receipt remains valid; normal query refresh will retry. */}
            }else{
                if(!episodeId||typeof basis.version!=="number")throw Error("缺少分集版本");
                const {production}=await editEpisodeProduction(episodeId,basis.version,[{type:"set_settings",patch:{directingRules:hasRules(valid.data)?valid.data:null}}],undefined,true);
                next={rules:directingRulesSchema.parse(production.draft.settings.directingRules??{}),version:production.revision};
            }
            setRead({...read,[scope]:next});setDraft(next.rules);setNote("正式规则已保存。历史创作规则与生成记录保持原样。");
            try{await onSaved?.();}catch{setNote("正式规则已保存，页面刷新失败，请重新读取。");}
        }catch(e){setError(e instanceof Error?e.message:String(e));}
        finally{setSaving(false);}
    };
    return <section className="space-y-3 rounded-xl border border-border bg-card p-3" data-studio-directing-rules>
        <header className="flex flex-wrap items-center justify-between gap-2">
            <div><h3 className="font-semibold">正式导演规则</h3><p className="text-xs text-muted-foreground">剧目默认，本集可单独覆盖。仅影响后续创作，不触发生成。</p></div>
            <div className="flex gap-1" role="group" aria-label="规则作用范围">
                {(["project","episode"] as const).map(s=><button key={s} type="button" aria-pressed={scope===s}
                    disabled={loading||saving||(s==="episode"&&!read?.episode)||(!read)}
                    className={actionClass+(scope===s?" bg-muted font-semibold":"")}
                    onClick={()=>{if(scope===s)return;if(dirty){setError("请先保存或放弃本范围的修改");return;}setScope(s);setDraft(read?.[s]?.rules??{});setError("");setNote("");}}>{s==="project"?"剧目":"当前集"}</button>)}
            </div>
        </header>
        <p className="text-xs text-muted-foreground">历史创作规则：未知（历史记录未登记）。未设置字段保持缺省，不回填虚构的历史值。</p>
        {read?.episodeUnavailable&&<p className="text-xs text-muted-foreground">本集规则暂不可编辑：{read.episodeUnavailable}</p>}
        {loading?<p className="text-sm">读取正式规则…</p>:basis&&<>
            <div className="text-xs text-muted-foreground">{hasRules(basis.rules)?"已登记正式规则":"本范围未登记正式规则"} · {scope==="episode"?"留空沿用剧目/系统规则":"留空沿用系统规则"}</div>
            <fieldset disabled={saving} className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {fields.map(([key,label,options])=><label key={key} className="grid gap-1 text-xs">{label}
                    <select aria-label={label} className={inputClass} value={draft[key]??""} onChange={e=>change(key,(e.target.value||undefined) as DirectingRules[typeof key])}>
                        <option value="">未单独设置</option>{options.map(([value,name])=><option value={value} key={value}>{name}</option>)}
                    </select>
                    <span className="text-muted-foreground">{effective&&`生效来源：${sourceLabel[effective.sources[key]]}`}</span>
                </label>)}
                {numbers.map(([key,label,min,max])=><label key={key} className="grid gap-1 text-xs">{label}
                    <input aria-label={label} type="number" className={inputClass} min={min} max={max} step={1} placeholder="未单独设置" value={draft[key]??""}
                        onChange={e=>change(key,e.target.value===""?undefined:Number(e.target.value))}/>
                </label>)}
                <div className="grid gap-1 text-xs">
                    <label><input type="checkbox" checked={!!draft.segmentRange} onChange={e=>change("segmentRange",e.target.checked?{...(effective?.rules.segmentRange??{min:8,max:15})}:undefined)}/> 单独设置段时长范围（秒）</label>
                    {draft.segmentRange&&<div className="flex gap-2">
                        <input aria-label="最短段时长" className={inputClass+" w-1/2"} type="number" min={4} max={15} step={0.1} value={draft.segmentRange.min} onChange={e=>change("segmentRange",{...draft.segmentRange!,min:Number(e.target.value)})}/>
                        <input aria-label="最长段时长" className={inputClass+" w-1/2"} type="number" min={4} max={15} step={0.1} value={draft.segmentRange.max} onChange={e=>change("segmentRange",{...draft.segmentRange!,max:Number(e.target.value)})}/>
                    </div>}
                </div>
                <label className="grid gap-1 text-xs sm:col-span-2 lg:col-span-3">导演补充说明
                    <textarea className={inputClass} rows={2} value={draft.directorNotes??""} placeholder="未单独设置" maxLength={4000} onChange={e=>change("directorNotes",e.target.value||undefined)}/>
                </label>
            </fieldset>
            {effective&&<p className="text-xs text-muted-foreground">本次评估：{effective.rules.pacing} · {effective.rules.dialogueDensity} · {effective.rules.segmentRange?.min}–{effective.rules.segmentRange?.max}s（不代表历史创作）</p>}
            {!valid.success&&<p role="alert" className="text-xs text-destructive">规则无效：请检查数值范围与段时长上下限。</p>}
            <footer className="flex flex-wrap gap-2">
                <button type="button" className={actionClass} disabled={!dirty||saving} onClick={()=>{setDraft(basis.rules);setError("");setNote("");}}>放弃修改</button>
                <button type="button" className={actionClass} disabled={saving||!hasRules(draft)} onClick={()=>{setDraft({});setNote("");}}>清除本范围覆盖</button>
                <button type="button" className={actionClass+" bg-primary text-primary-foreground"} disabled={!dirty||saving||!valid.success} onClick={()=>void save()}>{saving?"保存中…":"保存正式规则"}</button>
            </footer>
        </>}
        {error&&<p role="alert" className="text-xs text-destructive">{error}</p>}
        {note&&<p role="status" className="text-xs">{note}</p>}
        <button type="button" className={actionClass} disabled={saving||loading} onClick={async()=>{if(dirty){setError("请先放弃修改，再重新读取最新正式规则");return;}try{await folder?.refresh();setReload(x=>x+1);}catch(e){setError(String(e));}}}>重新读取正式规则</button>
    </section>;
}

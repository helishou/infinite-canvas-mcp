import {z} from "zod";
import {folderClipInput,folderExecutionHash} from "@basketikun/canvas-agent/drama/folder-execution";
import {readFolderProject,folderAssetRelativePath,type FolderProject,type FolderShot} from "@basketikun/canvas-agent/drama/folder-project";

import {parseFolderPrompt,structuredFolderPromptMarker} from "@basketikun/canvas-agent/drama/folder-prompt-timing";
import {buildFolderEditPlan,type FolderEditPlan} from "@basketikun/canvas-agent/drama/folder-transactions";
import type {Stores} from "../stores/index.js";
import {configuredModelCatalog,resolveModelScript} from "../canvas/model-workflow.js";
import {resolveVideoEngineTarget} from "../canvas/workflow-revision-pin.js";

type FolderPicture=ReturnType<typeof folderClipInput>["references"][number];
const sha=z.string().regex(/^[a-f0-9]{64}$/);
export const authoringFields=z.array(z.enum(["prompt","references","model","size"])).min(1).max(4).refine(v=>new Set(v).size===v.length);
type Field=z.infer<typeof authoringFields>[number];
type Locator={episodeId:string;clipId:string};
export type CandidateInputs={prompt?:string;model:string;size?:string;references?:Array<{id?:string;sha256:string;usage:string;role?:string;storageKey?:string}>};
export const candidateInputsSchema=z.object({prompt:z.string().optional(),model:z.string(),size:z.string().regex(/^[1-9]\d*x[1-9]\d*$/).optional(),
    references:z.array(z.object({id:z.string().optional(),sha256:sha,usage:z.string(),role:z.string().optional(),storageKey:z.string().optional()}).strict()).optional()}).strict();

const same=(a:unknown,b:unknown)=>folderExecutionHash(a)===folderExecutionHash(b);
const render=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
const dialogueParts=(s:string)=>s.match(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)??[];
const subjectParts=(s:string)=>s.match(/<Subject\s*\d+>/giu)??[];
const outside=(s:string,fn:(text:string)=>string)=>s.split(/(<d(?:\s[^>]*)?>[\s\S]*?<\/d>)/giu).map((v,i)=>i%2?v:fn(v)).join("");
export type RefinementSource={prompt:string;references:FolderPicture[]};
const sceneRecord=(p:FolderProject,t:Locator)=>{
    const ep=p.episodes[t.episodeId],scene=ep.scenes.map(id=>ep.sceneRecords[id]).find(s=>s.clips.some(c=>c.id===t.clipId));
    if(!scene)throw Error("正式片段不存在");
    return {ep,scene,clip:scene.clips.find(c=>c.id===t.clipId)!};
};
function slot(r:FolderPicture){return {assetId:r.assetId,purpose:r.purpose,shotIds:r.shotIds};}
function identify(p:FolderProject,seed:RefinementSource,live:ReturnType<typeof folderClipInput>,candidate:CandidateInputs,allowLookChange:boolean){
    if(!candidate.references)throw Error("候选没有冻结的参考图提交证据");
    // Only map slots that carry stable seed identity or a unique archived digest.
    // A replacement with a new digest is NOT inferred to be the same person.
    const seen=new Set<number>();
    return candidate.references.map(ref=>{
        if(ref.usage!=="reference")throw Error("首尾帧、视频或音频参考需独立创作，不能作为普通图改绑");
        const byId=/^picture-([1-9]\d*)$/.exec(ref.id??"");
        const seedSlot=byId?seed.references[Number(byId[1])-1]:undefined;
        const sameIdentity=seedSlot&&seedSlot.sha256===ref.sha256?live.references.filter(r=>same(slot(r),slot(seedSlot))&&r.lookId===seedSlot.lookId&&r.sha256===ref.sha256):[];
        const byDigest=live.references.filter(r=>r.sha256===ref.sha256&&(!ref.role||r.role===ref.role));
        let matches=sameIdentity.length===1?sameIdentity:byDigest;
        if(allowLookChange&&seedSlot&&seedSlot.sha256!==ref.sha256){
            const asset=p.assets[seedSlot.assetId],current=live.references.filter(r=>same(slot(r),slot(seedSlot)));
            if(asset&&current.length===1&&(!ref.role||ref.role===seedSlot.role)){
                const known=Object.entries(asset.looks).flatMap(([lookId,look])=>{
                    const relative=seedSlot.purpose==="identity"?look.portrait??look.main??look.fullbody:seedSlot.purpose==="body"?look.fullbody:look.main;
                    const file=relative?folderAssetRelativePath(asset)+"/"+relative:undefined;
                    return file&&p.inputHashes[file]===ref.sha256?[{...current[0],lookId,file,sha256:ref.sha256}]:[];
                });
                if(known.length===1)matches=known;else if(known.length>1)throw Error("候选造型身份不唯一");
            }
        }
        if(matches.length!==1||seen.has(matches[0].picture))throw Error("候选参考图身份不唯一或未登记，请在正式资产库明确改绑");
        seen.add(matches[0].picture);return matches[0];
    });
}
function remapNumeric(prompt:string,old:FolderPicture[],next:FolderPicture[]){
    const mapping=new Map(old.map((r,i)=>[i+1,next.findIndex(n=>same(slot(n),slot(r)))+1]));
    return outside(prompt,s=>s.replace(/<Picture\s*(\d+)>/giu,(_m,n)=>{
        const value=mapping.get(Number(n));if(!value)throw Error("无法保留旧 Picture 引用身份");return "<Picture "+value+">";
    }));
}
/** Reconstruct structured text only when shot boundaries and dialogue remain exact.
 * Never write the compiled timed prompt as replacement for the structured source. */
function structuredEdit(source:string,current:string,desired:string){
    const original=parseFolderPrompt(source);
    if(!original)return desired;
    if(!same(dialogueParts(current),dialogueParts(desired)))throw Error("候选对白与正式对白不一致；请在结构化对白编辑器修改");
    const split=(s:string)=>s.split(/(^\[Shot \d+\] [^\r\n]+$)/m);
    const before=split(current),after=split(desired);
    if(before.length!==after.length||before.length!==original.shots.length*2+1||before.some((v,i)=>i%2===1&&v!==after[i]))throw Error("候选镜头时间边界改变，无法安全逆向回写");
    const next=structuredClone(original);
    // A structured source has injected speech and independent shot text. Only
    // an unambiguous exact original text location is eligible for replacement.
    if(before[0]!==after[0])next.header=after[0].replace(/\n$/,"");
    for(let i=0;i<next.shots.length;i++){
        const oldBlock=before[i*2+2],newBlock=after[i*2+2];
        if(oldBlock===newBlock)continue;
        if(i===next.shots.length-1&&original.footer&&oldBlock.endsWith("\n"+original.footer)&&!newBlock.endsWith("\n"+original.footer))
            throw Error("候选改变结构化收尾，请在正式提示词编辑器修改");
        const oldText=original.shots[i].text;
        if(oldBlock.indexOf(oldText)<0||oldBlock.indexOf(oldText)!==oldBlock.lastIndexOf(oldText))throw Error("候选需在正式镜头编辑器中修改语义引用或对白附加块");
        const index=oldBlock.indexOf(oldText),prefix=oldBlock.slice(0,index),suffix=oldBlock.slice(index+oldText.length);
        if(!newBlock.startsWith(prefix)||!newBlock.endsWith(suffix))throw Error("候选更改了结构化对白或镜头外文本");
        next.shots[i].text=newBlock.slice(prefix.length,newBlock.length-suffix.length);
    }
    return structuredFolderPromptMarker+"\n"+JSON.stringify(next,null,2)+"\n";
}
export function buildRefinementAuthoringPlan(stores:Stores,p:FolderProject,t:Locator,seed:RefinementSource,candidate:CandidateInputs,fields:readonly Field[],selection?:{file:string;sha256:string;takeId:string}):{plan:FolderEditPlan;before:CandidateInputs;after:CandidateInputs}{
    const live=folderClipInput(p,t.episodeId,t.clipId),{ep,scene,clip}=sceneRecord(p,t);
    const scenePath="episodes/"+t.episodeId+"/scenes/"+scene.id+".json",promptPath="episodes/"+t.episodeId+"/prompts/"+t.clipId+".md";
    const nextClip={...clip};let nextShots:FolderShot[]=scene.shots;const overrides:Record<string,string>={};
    let refs=live.references,desired=live.compiledPrompt,source=live.sourcePrompt;
    if(fields.includes("references")||fields.includes("prompt")){
        const ordered=identify(p,seed,live,candidate,fields.includes("references"));
        if(ordered.length!==live.references.length)throw Error("候选参考图增删改变正式镜头引用；请在正式资产入口处理");
        if(fields.includes("references")){
            refs=ordered;
            const lookUpdates=new Map<string,string>();
            for(const r of ordered){
                const prev=live.references.find(x=>same(slot(x),slot(r)));
                if(!prev)throw Error("候选引用与原镜头范围不一致");
                if(prev.lookId===r.lookId)continue;
                for(const shotId of r.shotIds){
                    const k=shotId+"/"+r.assetId,existing=lookUpdates.get(k);
                    if(existing&&existing!==r.lookId)throw Error("同一镜头的角色造型冲突");
                    lookUpdates.set(k,r.lookId);
                }
            }
            if(lookUpdates.size){
                nextShots=scene.shots.map(s=>{
                    if(!clip.shotIds.includes(s.id))return s;
                    const patch=<T extends {assetId:string;lookId?:string}>(ref:T):T=>{
                        const lookId=lookUpdates.get(s.id+"/"+ref.assetId);
                        return lookId?{...ref,lookId}:ref;
                    };
                    return {...s,characters:s.characters.map(patch),...(s.scene?{scene:patch(s.scene)}:{}),...(s.props?{props:s.props.map(patch)}:{})};
                });
            }
            if(!same(ordered.map(slot),live.references.map(slot))){
                if(subjectParts(live.compiledPrompt).length)throw Error("包含 Subject 的顺序变化需在正式主体编辑器核对身份");
                nextClip.pictureOrder=ordered.map(r=>({...slot(r),purpose:z.enum(["identity","body","environment","prop"]).parse(r.purpose)}));
                if(p.project.formatVersion!==2)overrides["project.json"]=render({...p.project,formatVersion:2});
                if(!fields.includes("prompt")){
                    if(subjectParts(source).length)throw Error("参考顺序变化涉及 Subject 编号；需明确一起采纳正文");
                    // Structured JSON strings retain their syntax; numeric tags inside literal dialogue are untouched.
                    if(parseFolderPrompt(source)){
                        const structured=parseFolderPrompt(source)!;
                        structured.header=remapNumeric(structured.header,live.references,refs);
                        structured.footer=remapNumeric(structured.footer,live.references,refs);
                        structured.shots=structured.shots.map(s=>({...s,text:remapNumeric(s.text,live.references,refs)}));
                        source=structuredFolderPromptMarker+"\n"+JSON.stringify(structured,null,2)+"\n";
                    }else source=remapNumeric(source,live.references,refs);
                }
            }
        }else if(!same(ordered.map(slot),live.references.map(slot)))throw Error("候选正文使用了不同图片编号，请同时采纳参考图顺序");
        if(fields.includes("prompt")){
            if(candidate.prompt===undefined||!candidate.prompt.trim())throw Error("候选缺少冻结正文证据");
            if(!same(dialogueParts(live.compiledPrompt),dialogueParts(candidate.prompt))||!same((live.compiledPrompt.match(/<\/?(?:d\b|scenetrans|cutoff)[^>]*>/giu)??[]),(candidate.prompt.match(/<\/?(?:d\b|scenetrans|cutoff)[^>]*>/giu)??[])))throw Error("候选改变正式对白，请在正式对白编辑器修改");
            if(!same(subjectParts(live.compiledPrompt),subjectParts(candidate.prompt)))throw Error("候选主体编号变化需核对参考图");
            desired=candidate.prompt;
            if(desired!==live.compiledPrompt)source=structuredEdit(source,live.compiledPrompt,desired);
        }
    }
    if(fields.includes("model")){
        const config=stores.settings.get("ai.config");
        if(!configuredModelCatalog(config,{capability:"video"}).some(m=>m.id===candidate.model)||!resolveVideoEngineTarget(config,candidate.model)||resolveModelScript(config,candidate.model))
            throw Error("候选模型不是已配置的固定视频工作流");
        nextClip.videoModel=candidate.model;
    }
    if(fields.includes("size")){
        if(!candidate.size)throw Error("候选缺少实际生成尺寸证据");
        nextClip.videoSize=candidate.size;
    }
    if(!same(nextClip,clip)||!same(nextShots,scene.shots))overrides[scenePath]=render({...scene,shots:nextShots,clips:scene.clips.map(c=>c.id===t.clipId?nextClip:c)});
    if(source!==live.sourcePrompt)overrides[promptPath]=source;
    if(selection)overrides["episodes/"+t.episodeId+"/selections.json"]=render({...ep.selections,[t.clipId]:selection});
    const prospective=readFolderProject(p.root,{textOverrides:overrides});
    const next=folderClipInput(prospective,t.episodeId,t.clipId);
    if(fields.includes("prompt")&&next.compiledPrompt!==desired)throw Error("候选正文无法无损映射至正式结构，不改动任何文件");
    const expectedRefs=refs.map(r=>[slot(r),r.lookId,r.sha256]);
    if(!same(next.references.map(r=>[slot(r),r.lookId,r.sha256]),expectedRefs))throw Error("正式引用身份与候选映射不一致");
    const before={prompt:live.compiledPrompt,model:clip.videoModel??"",size:clip.videoSize,references:live.references.map(r=>({sha256:r.sha256,usage:"reference",role:r.role,id:r.assetId+"/"+r.lookId+"/"+r.purpose}))};
    const after={prompt:next.compiledPrompt,model:nextClip.videoModel??"",size:nextClip.videoSize,references:next.references.map(r=>({sha256:r.sha256,usage:"reference",role:r.role,id:r.assetId+"/"+r.lookId+"/"+r.purpose}))};
    // Full current project CAS is intentional: references may resolve through
    // any asset look/default and a selection change may point at prior media.
    const readPaths=Object.keys(p.inputHashes).filter(file=>!file.startsWith("media/videos/"));
    const plan=buildFolderEditPlan(p.inputHashes,Object.entries(overrides).map(([path,after])=>({path,after})),{readPaths});
    return {plan,before,after};
}

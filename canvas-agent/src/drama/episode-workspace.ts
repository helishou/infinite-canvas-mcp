import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { canonicalProduction, workspaceShotTextFields, productionEditSchema, type ProductionOperation } from "./production-contract.js";
import { BackendClientError } from "../runtime/backend-client.js";
import { productionOwnerPath, PRODUCTION_EDIT_SUFFIX } from "./production-owner.js";
import { productionWriteReceipt } from "./production-read.js";
import { executeProductionTool } from "./production-tools.js";

type Api = {get(path:string):Promise<unknown>;post(path:string,body:unknown):Promise<unknown>;backendUrl?:string};
type Owner = {kind:"episode"|"canvas";id:string};
type Clip = {targetId:string;clipNumber:number;duration?:number;nodeId:string|null;segmentId:string|null;prompt:string|null;promptBasis:string|null;bindingStatus:string;shots?:Array<{shotId:string}>;references?:unknown;referenceIssues?:unknown;selectedResult?:{storageKey?:string;sha256?:string|null;durationMs?:number|null;generationLogId?:unknown;inputOutdated?:boolean;takeVersion?:number;takeSha256?:string;provenance?:import("./clip-freshness.js").SelectedClipProvenanceSummary}|null};
type Checkout = {owner:Owner;episodeId:string;dramaId?:string|null;episodeNumber?:number|null;revision:number;checkoutFingerprint:string;clips:Clip[];shots:Array<Record<string,unknown>>;segments:Array<Record<string,unknown>>;assets:unknown;scriptScenes:unknown;originalText:string;settings:unknown;utterances:unknown;ledger:unknown;storyBeats?:unknown;episodeTitle?:string;finalResource?:unknown};
type Manifest = {version:1;shotEditing?:true;backendUrl?:string;owner:Owner;revision:number;checkoutFingerprint:string;baselineHash:string;files:Record<string,string>;clips:Array<Clip & {file:string;originalHash:string}>};
const sha = (value:string) => createHash("sha256").update(value).digest("hex");
const json = (value:unknown) => JSON.stringify(value,null,2)+"\n";
const exists = (file:string) => fs.existsSync(file);

function readFile(root:string, relative:string) {
    const absolute=path.resolve(root,relative);
    if (!absolute.startsWith(path.resolve(root)+path.sep)) throw new Error("Invalid workspace path");
    // Never follow workspace symlinks outside the explicitly selected directory.
    let candidate=absolute;
    while(candidate!==path.resolve(root)){if(fs.lstatSync(candidate).isSymbolicLink())throw new Error("Workspace symlink is not supported: "+relative);candidate=path.dirname(candidate);}
    return fs.readFileSync(absolute,"utf8");
}
const parse = <T>(root:string,file:string):T => JSON.parse(readFile(root,file)) as T;
function writeNew(root:string,relative:string,value:string) {
    const absolute=path.resolve(root,relative);
    if(!absolute.startsWith(path.resolve(root)+path.sep))throw new Error("Invalid workspace path");
    let current=path.resolve(root);
    for(const part of path.relative(root,path.dirname(absolute)).split(path.sep).filter(Boolean)){
        current=path.join(current,part);
        if(exists(current)){if(fs.lstatSync(current).isSymbolicLink()||!fs.lstatSync(current).isDirectory())throw new Error("Workspace directory is not safe: "+relative);}
        else fs.mkdirSync(current,{mode:0o700});
    }
    fs.writeFileSync(absolute,value,{flag:"wx",mode:0o600});
}
function writeJsonOnce(root:string, relative:string, value:unknown) {
    const dest=path.join(root,relative),temporary=dest+"."+randomUUID()+".tmp";
    if(exists(dest))throw new Error("Existing durable record: "+relative);
    writeNew(root,path.relative(root,temporary),json(value));
    try { fs.linkSync(temporary,dest); } finally { fs.unlinkSync(temporary); }
}
function assertCheckout(value:any): asserts value is Checkout {
    if(!value || !["episode","canvas"].includes(value.owner?.kind) || typeof value.owner?.id!=="string" || !Number.isSafeInteger(value.revision)
        || !/^[a-f0-9]{64}$/.test(value.checkoutFingerprint)||!Array.isArray(value.clips)||!Array.isArray(value.shots)||!Array.isArray(value.segments))
        throw new Error("Backend does not support episode checkout; update it first");
    const seen=new Set<string>(),numbers=new Set<number>();
    for(const c of value.clips){
        if(typeof c.targetId!=="string"||!c.targetId||seen.has(c.targetId)||!Number.isSafeInteger(c.clipNumber)||c.clipNumber<1||numbers.has(c.clipNumber))throw new Error("Invalid episode Clip identity");
        seen.add(c.targetId);numbers.add(c.clipNumber);
    }
}
export async function inspectEpisode(api:Api,owner:Owner):Promise<Checkout> {
    // HTTP has no MCP response-size cap. File checkout writes JSON once, rather
    // than repeatedly transferring the same creative context into a model.
    const response:any=await executeProductionTool(api,"production_get",{...owner,view:"checkout"});
    assertCheckout(response.production);
    if(response.production.owner.kind!==owner.kind||response.production.owner.id!==owner.id)throw new Error("Checkout owner mismatch; use the canonical episode identity");
    return response.production;
}
export async function checkoutEpisode(api:Api,owner:Owner,root:string) {
    if(exists(root))throw new Error("Checkout directory already exists; use a new directory to preserve edits");
    const snapshot=await inspectEpisode(api,owner);
    return writeEpisodeWorkspace(api,snapshot,root);
}
function writeEpisodeWorkspace(api:Api,snapshot:Checkout,root:string) {
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    const files:Record<string,string>={};
    const put=(file:string,value:string)=>{writeNew(root,file,value);files[file]=sha(value);};
    put("PROJECT.md","# Canvas episode workspace\n\nEdit clips/*/prompt.md and existing string-valued creative fields in clips/*/shots.json (source.title, visual, camera, description, action, imagePrompt, videoPrompt, state_description, transition). IDs, timing, dialogue, memberships and references remain read-only. Other files are read-only context. Run canvas diff before applying. After a committed batch, checkout a new directory for new edits.\n");
    put("script.md",snapshot.originalText || "");
    put("storyboard.json",json({shots:snapshot.shots,segments:snapshot.segments,scriptScenes:snapshot.scriptScenes,utterances:snapshot.utterances,ledger:snapshot.ledger}));
    put("assets/catalog.json",json(snapshot.assets));
    put("episode.json",json({owner:snapshot.owner,episodeTitle:snapshot.episodeTitle,settings:snapshot.settings,storyBeats:snapshot.storyBeats}));
    const clips:Manifest["clips"]=[];
    const sourceShots=new Map(snapshot.shots.map(shot=>[String(shot.id),shot]));
    for(const clip of snapshot.clips){
        const dir="clips/"+String(clip.clipNumber).padStart(3,"0");
        put(dir+"/context.json",json({...clip,prompt:undefined,promptBasis:undefined,shots:undefined,references:undefined,referenceIssues:undefined,selectedResult:undefined}));
        put(dir+"/shots.json",json((clip.shots||[]).map(shot=>({timing:shot,source:sourceShots.get(shot.shotId)??null}))));
        put(dir+"/references.json",json({references:clip.references??null,issues:clip.referenceIssues??null}));
        put(dir+"/result.json",json(clip.selectedResult??null));
        if(clip.bindingStatus!=="resolved"||typeof clip.prompt!=="string"||!clip.promptBasis||!clip.segmentId||!clip.nodeId)continue;
        const file=dir+"/prompt.md";
        writeNew(root,file,clip.prompt);
        clips.push({targetId:clip.targetId,clipNumber:clip.clipNumber,nodeId:clip.nodeId,segmentId:clip.segmentId,prompt:null,promptBasis:clip.promptBasis,bindingStatus:clip.bindingStatus,file,originalHash:sha(clip.prompt)});
    }
    put("final/result.json",json(snapshot.finalResource??null));
    const baseline=json(snapshot);
    put(".canvas/baseline.json",baseline);
    const manifest:Manifest={version:1,shotEditing:true,backendUrl:api.backendUrl,owner:snapshot.owner,revision:snapshot.revision,checkoutFingerprint:snapshot.checkoutFingerprint,baselineHash:sha(baseline),files,clips};
    writeNew(root,".canvas/manifest.json",json(manifest));
    return {owner:snapshot.owner,revision:snapshot.revision,clips:snapshot.clips.length,editableClips:clips.length,directory:path.resolve(root)};
}
/** Project checkout contains independently revisioned episode workspaces. No
 * media is copied, no project-wide transaction is implied, and no file is an
 * editable source of truth except the existing per-episode prompt files. */
export async function checkoutProject(api:Api,dramaId:string,root:string,episodeIds?:readonly string[]) {
    if(exists(root))throw new Error("Checkout directory already exists; use a new directory to preserve edits");
    if(episodeIds&&(!episodeIds.length||new Set(episodeIds).size!==episodeIds.length))throw new Error("Invalid episode selection");
    const base="/drama/projects/"+encodeURIComponent(dramaId);
    const [project,catalog]=await Promise.all([api.get(base),api.get(base+"/production/asset-coverage?catalogOnly=true")]) as any[];
    if(project?.drama?.id!==dramaId||catalog?.coverage?.dramaId!==dramaId||!Array.isArray(catalog.coverage.catalog))throw new Error("Project checkout owner mismatch");
    const episodes:Array<{id:string;dramaId:string;episodeNumber:number;title:string}>=[],ids=new Set<string>();
    let total:number|undefined;
    for(let page=1;;page++){
        const result:any=await api.get(base+"/episodes?view=summary&pageSize=100&page="+page);
        if(result.dramaId!==dramaId||result.page!==page||result.pageSize!==100||!Number.isSafeInteger(result.total)||result.total<0||!Array.isArray(result.episodes)||result.episodes.length>100)throw new Error("Invalid project episode listing");
        total??=Number(result.total);
        if(total!==result.total)throw new Error("Episode listing changed during checkout");
        for(const ep of result.episodes){
            if(ep.dramaId!==dramaId||typeof ep.id!=="string"||!ep.id||ids.has(ep.id)||!Number.isSafeInteger(ep.episodeNumber)||ep.episodeNumber<1)throw new Error("Episode listing is ambiguous");
            ids.add(ep.id);episodes.push(ep);
        }
        if(episodes.length===total)break;
        if(!result.episodes.length||episodes.length>total)throw new Error("Episode listing changed during checkout");
    }
    if(episodeIds?.some(id=>!ids.has(id)))throw new Error("Selected episode does not belong to this project");
    const chosen=episodes.filter(ep=>!episodeIds||episodeIds.includes(ep.id));
    if(!chosen.length)throw new Error("No episodes to checkout");
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    writeNew(root,"PROJECT.md","# Canvas project workspace\n\n"+String(project.drama.name||dramaId)+"\n\nEach episode has an independent Backend revision. Edit its clips/*/prompt.md, then run canvas diff and canvas apply --edit-only on that episode directory. Shared assets and story files are read-only context. No media bytes are copied.\n");
    writeNew(root,"project.json",json(project.drama));
    writeNew(root,"story/outline.md",String(project.drama.outline||""));
    writeNew(root,"story/description.md",String(project.drama.description||""));
    writeNew(root,"assets/catalog.json",json(catalog.coverage.catalog));
    writeNew(root,"episodes/index.json",json(episodes));
    const entries=[];
    // Export one episode at a time so even a large drama need not retain its
    // full production graph in CLI memory. On failure no completed project
    // manifest is written; already exported episode workspaces stay usable.
    for(const episode of chosen){
        const snapshot=await inspectEpisode(api,{kind:"episode",id:episode.id});
        if(snapshot.dramaId!==dramaId||snapshot.episodeNumber!==episode.episodeNumber)throw new Error("Episode moved during checkout: "+episode.id);
        const relative="episodes/"+String(episode.episodeNumber).padStart(3,"0")+"-"+sha(episode.id).slice(0,16);
        const result=writeEpisodeWorkspace(api,snapshot,path.join(root,relative));
        entries.push({episodeId:episode.id,episodeNumber:episode.episodeNumber,title:episode.title,revision:result.revision,checkoutFingerprint:snapshot.checkoutFingerprint,directory:relative});
    }
    writeNew(root,".canvas/manifest.json",json({version:1,kind:"project",dramaId,backendUrl:api.backendUrl,scope:"independent_episode_snapshots",episodes:entries}));
    return {dramaId,directory:path.resolve(root),episodes:entries,mediaCopied:false};
}
function loadWorkspace(root:string) {
    if(fs.lstatSync(root).isSymbolicLink())throw new Error("Workspace root may not be a symlink");
    const m=parse<Manifest>(root,".canvas/manifest.json");
    if(m.version!==1||!m.owner||!Array.isArray(m.clips)||!m.files)throw new Error("Unsupported workspace manifest");
    const baseline=readFile(root,".canvas/baseline.json");
    if(sha(baseline)!==m.baselineHash)throw new Error("Checkout baseline changed; checkout a new workspace");
    const snapshot=JSON.parse(baseline);assertCheckout(snapshot);
    if(snapshot.owner.kind!==m.owner.kind||snapshot.owner.id!==m.owner.id||snapshot.revision!==m.revision||snapshot.checkoutFingerprint!==m.checkoutFingerprint)
        throw new Error("Workspace baseline owner or revision mismatch");
    const shotFiles=new Set(m.shotEditing===true?snapshot.clips.map(c=>"clips/"+String(c.clipNumber).padStart(3,"0")+"/shots.json"):[]);
    for(const [file,hash] of Object.entries(m.files))if(!shotFiles.has(file)&&sha(readFile(root,file))!==hash)throw new Error("Read-only context changed: "+file);
    const shotChanges:Array<{targetId:string;clipNumber:number;shotId:string;file:string;patch:Record<string,string>;before:Record<string,unknown>}>=[],seenShots=new Set<string>();
    const sourceShots=new Map(snapshot.shots.map(shot=>[String(shot.id),shot]));
    for(const clip of snapshot.clips){
        const file="clips/"+String(clip.clipNumber).padStart(3,"0")+"/shots.json";
        if(!shotFiles.has(file))continue;
        const previous=(clip.shots||[]).map(shot=>({timing:shot,source:sourceShots.get(shot.shotId)??null}));
        const next=parse<unknown>(root,file);
        if(canonicalProduction(previous)===canonicalProduction(next))continue;
        if(clip.bindingStatus!=="resolved"||!clip.promptBasis||!clip.nodeId||!clip.segmentId||!Array.isArray(next)||next.length!==previous.length)
            throw new Error("Cannot edit unresolved Clip or alter shot membership: "+file);
        for(const [i,before] of previous.entries()){
            const after=next[i];
            if(!before.source||!after||typeof after!=="object"||Array.isArray(after)||Object.keys(after).some(k=>k!=="timing"&&k!=="source")||
                canonicalProduction(after.timing)!==canonicalProduction(before.timing)||!after.source||typeof after.source!=="object"||Array.isArray(after.source))
                throw new Error("Shot identity/timing is read-only: "+file);
            const patch:Record<string,string>={},original:Record<string,unknown>={};
            for(const key of new Set([...Object.keys(before.source),...Object.keys(after.source)])){
                if(canonicalProduction(before.source[key])===canonicalProduction(after.source[key]))continue;
                if(!(workspaceShotTextFields as readonly string[]).includes(key)||typeof after.source[key]!=="string"||
                    before.source[key]!==undefined&&typeof before.source[key]!=="string")
                    throw new Error("Read-only shot field changed: "+file+" "+key);
                patch[key]=after.source[key];original[key]=before.source[key];
            }
            if(!Object.keys(patch).length)continue;
            if(seenShots.has(before.timing.shotId))throw new Error("Duplicate shot edit: "+before.timing.shotId);
            seenShots.add(before.timing.shotId);
            shotChanges.push({targetId:clip.targetId,clipNumber:clip.clipNumber,shotId:before.timing.shotId,file,patch,before:original});
        }
    }
    const editable=snapshot.clips.filter(c=>c.bindingStatus==="resolved"&&typeof c.prompt==="string"&&c.promptBasis&&c.nodeId&&c.segmentId);
    if(editable.length!==m.clips.length)throw new Error("Workspace clip manifest mismatch");
    const changes=editable.flatMap((clip,i)=>{
        const entry=m.clips[i],file="clips/"+String(clip.clipNumber).padStart(3,"0")+"/prompt.md";
        if(entry.file!==file||entry.targetId!==clip.targetId||entry.nodeId!==clip.nodeId||entry.segmentId!==clip.segmentId||entry.promptBasis!==clip.promptBasis||entry.originalHash!==sha(clip.prompt!))
            throw new Error("Workspace target manifest mismatch");
        const prompt=readFile(root,file);
        return prompt===clip.prompt?[]:[{targetId:clip.targetId,clipNumber:clip.clipNumber,file,beforeHash:sha(clip.prompt!),afterHash:sha(prompt),oldPrompt:clip.prompt!,prompt,
            nodeId:clip.nodeId!,segmentId:clip.segmentId!,expectedPromptBasis:clip.promptBasis!}];
    });
    return {m,changes,shotChanges,snapshot};
}
export function diffEpisode(root:string) {
    const {m,changes,shotChanges}=loadWorkspace(root);
    return {owner:m.owner,revision:m.revision,changes:changes.map(({nodeId,segmentId,expectedPromptBasis,...diff})=>diff),...(shotChanges.length?{shotChanges}: {})};
}
export async function applyEpisode(api:Api,root:string,agentAuthored=false) {
    const {m,changes,shotChanges,snapshot}=loadWorkspace(root);
    if(m.backendUrl&&m.backendUrl!==api.backendUrl)throw new Error("Workspace belongs to another Backend endpoint");
    const active=".canvas/pending.json", receipt=".canvas/receipt.json";
    const pendingPath=path.join(root,active);
    const promptOps:ProductionOperation[]=changes.map(change=>({
        type:"set_director_clip_prompt",nodeId:change.nodeId,segmentId:change.segmentId,expectedPromptBasis:change.expectedPromptBasis,
        prompt:change.prompt,confirmed:true,allowDirectClipEdit:true,reason:"Apply reviewed episode workspace edits"
    }));
    const shotOps:ProductionOperation[]=shotChanges.map(change=>({type:"patch_director_source",entity:"shot",id:change.shotId,patch:change.patch}));
    const selected=new Set([...shotChanges,...changes].map(change=>change.targetId));
    const draft={kind:m.owner.kind,id:m.owner.id,expectedRevision:m.revision,editOnly:true,...(agentAuthored?{agentAuthored:true as const}:{}),ops:[...shotOps,...promptOps],
        ...(shotChanges.length?{workspaceClipBases:snapshot.clips.filter(clip=>selected.has(clip.targetId)).map(clip=>({targetId:clip.targetId,nodeId:clip.nodeId!,segmentId:clip.segmentId!,basis:clip.promptBasis!}))}:{})};
    if(exists(path.join(root,receipt))){
        const saved=parse<{requestHash:string;result:unknown}>(root,receipt);
        if(saved.requestHash!==sha(canonicalProduction(draft)))throw new Error("This checkout has already committed; checkout a new directory for further edits");
        return saved.result;
    }
    if(!draft.ops.length&&!exists(pendingPath))return {ok:true,noChanges:true,mediaSubmitted:false};
    const requestHash=sha(canonicalProduction(draft));
    let pending:{operationId:string;requestHash:string;draft:typeof draft};
    if(exists(pendingPath)){
        pending=parse(root,active);
        if(sha(canonicalProduction(pending.draft))!==pending.requestHash||pending.requestHash!==requestHash)
            throw new Error("Original submission unresolved; restore the original edit set and recover its receipt before new changes");
    }else{
        pending={operationId:randomUUID(),requestHash,draft};writeJsonOnce(root,active,pending);
    }
    // Retain the exact operation ID and request across network loss. No
    // automatically generated replacement operation and no production run.
    let result:any;
    try {
        if(pending.draft.workspaceClipBases){
            const {kind,id,...body}=pending.draft;
            const input=productionEditSchema.parse({...body,operationId:pending.operationId});
            const raw=await api.post(productionOwnerPath({kind,id})+PRODUCTION_EDIT_SUFFIX,input);
            result=productionWriteReceipt(raw,{tool:"production_edit",input:{kind,id,...input}});
        }else result=await executeProductionTool(api,"production_edit",{...pending.draft,operationId:pending.operationId});
    }
    catch(error) {
        // Only a definitive rejected request can be discarded from the active
        // attempt. Keep an immutable copy, and allow corrected local files.
        if(error instanceof BackendClientError && error.status && [400,409,422].includes(error.status) && error.committed!==true && ["WORKSPACE_EDIT_BASE_CHANGED","WORKSPACE_EDIT_SCOPE_INVALID","CLIP_PROMPT_BASIS_CHANGED","CLIP_CANVAS_REVISION_CHANGED","INVALID_SCHEMA","INVALID_OPERATION","PRODUCTION_BLOCKED","PROMPT_INCOMPLETE_H3_SIX_SECTION","CLIP_DIALOGUE_MISMATCH","EDIT_TARGET_MISMATCH"].includes(error.code||"")){
            const failed=".canvas/rejected/"+pending.operationId+".json";
            writeJsonOnce(root,failed,{...pending,code:error.code,diagnostics:error.diagnostics});
            fs.unlinkSync(pendingPath);
        }
        throw error;
    }
    if(result.ok!==true||result.mediaAuthorized!==false||result.mediaSubmitted!==false||!Number.isSafeInteger(result.production?.revision))
        throw new Error("Backend did not confirm the edit-only receipt; preserve the pending request");
    const normalized=JSON.parse(JSON.stringify(result));
    writeJsonOnce(root,receipt,{requestHash,result:normalized});
    return normalized;
}

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { canonicalProduction } from "./production-contract.js";
import { BackendClientError } from "../runtime/backend-client.js";
import { executeProductionTool } from "./production-tools.js";

type Api = {get(path:string):Promise<unknown>;post(path:string,body:unknown):Promise<unknown>;backendUrl?:string};
type Owner = {kind:"episode"|"canvas";id:string};
type Clip = {targetId:string;clipNumber:number;nodeId:string|null;segmentId:string|null;prompt:string|null;promptBasis:string|null;bindingStatus:string};
type Checkout = {owner:Owner;episodeId:string;revision:number;checkoutFingerprint:string;clips:Clip[];shots:Array<Record<string,unknown>>;segments:Array<Record<string,unknown>>;assets:unknown;scriptScenes:unknown;originalText:string;settings:unknown;utterances:unknown;ledger:unknown;storyBeats?:unknown;episodeTitle?:string;finalResource?:unknown};
type Manifest = {version:1;backendUrl?:string;owner:Owner;revision:number;checkoutFingerprint:string;baselineHash:string;files:Record<string,string>;clips:Array<Clip & {file:string;originalHash:string}>};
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
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    const files:Record<string,string>={};
    const put=(file:string,value:string)=>{writeNew(root,file,value);files[file]=sha(value);};
    put("PROJECT.md","# Canvas episode workspace\n\nEdit only clips/*/prompt.md. Other files are read-only context. Run canvas diff before applying. After a committed batch, checkout a new directory for new edits.\n");
    put("script.md",snapshot.originalText || "");
    put("storyboard.json",json({shots:snapshot.shots,segments:snapshot.segments,scriptScenes:snapshot.scriptScenes,utterances:snapshot.utterances,ledger:snapshot.ledger}));
    put("assets/catalog.json",json(snapshot.assets));
    put("episode.json",json({owner:snapshot.owner,episodeTitle:snapshot.episodeTitle,settings:snapshot.settings,storyBeats:snapshot.storyBeats}));
    const clips:Manifest["clips"]=[];
    for(const clip of snapshot.clips){
        const dir="clips/"+String(clip.clipNumber).padStart(3,"0");
        put(dir+"/context.json",json({...clip,prompt:undefined,promptBasis:undefined}));
        if(clip.bindingStatus!=="resolved"||typeof clip.prompt!=="string"||!clip.promptBasis||!clip.segmentId||!clip.nodeId)continue;
        const file=dir+"/prompt.md";
        writeNew(root,file,clip.prompt);
        clips.push({targetId:clip.targetId,clipNumber:clip.clipNumber,nodeId:clip.nodeId,segmentId:clip.segmentId,prompt:null,promptBasis:clip.promptBasis,bindingStatus:clip.bindingStatus,file,originalHash:sha(clip.prompt)});
    }
    const baseline=json(snapshot);
    put(".canvas/baseline.json",baseline);
    const manifest:Manifest={version:1,backendUrl:api.backendUrl,owner:snapshot.owner,revision:snapshot.revision,checkoutFingerprint:snapshot.checkoutFingerprint,baselineHash:sha(baseline),files,clips};
    writeNew(root,".canvas/manifest.json",json(manifest));
    return {owner:snapshot.owner,revision:snapshot.revision,clips:snapshot.clips.length,editableClips:clips.length,directory:path.resolve(root)};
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
    for(const [file,hash] of Object.entries(m.files))if(sha(readFile(root,file))!==hash)throw new Error("Read-only context changed: "+file);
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
    return {m,changes};
}
export function diffEpisode(root:string) {
    const {m,changes}=loadWorkspace(root);
    return {owner:m.owner,revision:m.revision,changes:changes.map(({nodeId,segmentId,expectedPromptBasis,...diff})=>diff)};
}
export async function applyEpisode(api:Api,root:string) {
    const {m,changes}=loadWorkspace(root);
    if(m.backendUrl&&m.backendUrl!==api.backendUrl)throw new Error("Workspace belongs to another Backend endpoint");
    const active=".canvas/pending.json", receipt=".canvas/receipt.json";
    const pendingPath=path.join(root,active);
    const draft={kind:m.owner.kind,id:m.owner.id,expectedRevision:m.revision,editOnly:true,ops:changes.map(change=>({
        type:"set_director_clip_prompt",nodeId:change.nodeId,segmentId:change.segmentId,expectedPromptBasis:change.expectedPromptBasis,
        prompt:change.prompt,confirmed:true,allowDirectClipEdit:true,reason:"Apply reviewed episode workspace edits"
    }))};
    if(exists(path.join(root,receipt))){
        const saved=parse<{requestHash:string;result:unknown}>(root,receipt);
        if(saved.requestHash!==sha(canonicalProduction(draft)))throw new Error("This checkout has already committed; checkout a new directory for further edits");
        return saved.result;
    }
    if(!changes.length&&!exists(pendingPath))return {ok:true,noChanges:true,mediaSubmitted:false};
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
    try { result=await executeProductionTool(api,"production_edit",{...pending.draft,operationId:pending.operationId}); }
    catch(error) {
        // Only a definitive rejected request can be discarded from the active
        // attempt. Keep an immutable copy, and allow corrected local files.
        if(error instanceof BackendClientError && error.status && [400,409,422].includes(error.status) && error.committed!==true && ["CLIP_PROMPT_BASIS_CHANGED","CLIP_CANVAS_REVISION_CHANGED","INVALID_SCHEMA","INVALID_OPERATION","PRODUCTION_BLOCKED","PROMPT_INCOMPLETE_H3_SIX_SECTION","CLIP_DIALOGUE_MISMATCH","EDIT_TARGET_MISMATCH"].includes(error.code||"")){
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

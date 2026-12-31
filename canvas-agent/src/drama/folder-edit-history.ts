import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {type FolderProject,folderProjectSchema,folderEpisodeSchema,folderSceneSchema,folderAssetSchema,resolveFolderPath,hashFolderFile} from "./folder-project.js";
import {withFolderLock,pendingFolderJournals} from "./folder-transactions.js";
import {canonicalProduction} from "./production-canonical.js";

const sha=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const hex=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const stableId=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value);
const safePart=(part:string)=>!!part&&part!=="."&&part!==".."&&!/[<>:"/\\|?*\u0000-\u001f]/.test(part)&&!/[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
const sourcePath=(file:string)=>file.split("/").every(safePart)&&(file==="project.json"||(/^story\//.test(file)&&file.toLowerCase().endsWith(".md"))||/^assets\/(characters|scenes|props)\/[A-Za-z0-9][A-Za-z0-9_-]*\/asset\.json$/.test(file)||/^episodes\/[A-Za-z0-9][A-Za-z0-9_-]*\/(episode\.json|script\.md|selections\.json|scenes\/[A-Za-z0-9][A-Za-z0-9_-]*\.json|prompts\/[A-Za-z0-9][A-Za-z0-9_-]*\.md)$/.test(file));
function checkedDir(root:string,parts:string[],create=false):string {
    let current=path.resolve(root);
    for(const part of ["",...parts]){
        if(part){if(!safePart(part))throw Error("Unsafe history path");current=path.join(current,part);}
        let stat=fs.lstatSync(current,{throwIfNoEntry:false});
        if(!stat&&create&&part){try{fs.mkdirSync(current,{mode:0o700});syncDir(path.dirname(current));}catch(err){if((err as NodeJS.ErrnoException).code!=="EEXIST")throw err;}stat=fs.lstatSync(current,{throwIfNoEntry:false});}
        if(!stat||!stat.isDirectory()||stat.isSymbolicLink())throw Error("Missing or unsafe directory: "+current);
    }
    return current;
}
const historyDir=(root:string,part:"objects"|"commits",create=false)=>checkedDir(root,[".canvas","history","edits",part],create);
function syncDir(dir:string){if(process.platform==="win32")return;const fd=fs.openSync(dir,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function readRegular(file:string){
    const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error("Unsafe history file: "+file);
    return fs.readFileSync(file);
}
/** Publish flushed bytes atomically without replacing an existing path, even when an editor ignores our lock. */
function publishExclusive(dir:string,name:string,bytes:Buffer,allowExisting=false){
    const target=path.join(dir,name),temp=path.join(dir,"."+randomUUID()+".tmp");
    const fd=fs.openSync(temp,"wx",0o600);
    try{
        try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        try{fs.linkSync(temp,target);}catch(err){
            if((err as NodeJS.ErrnoException).code!=="EEXIST"||!allowExisting||!readRegular(target).equals(bytes))throw err;
        }
        syncDir(dir);
    }finally{fs.unlinkSync(temp);}
}
export type FolderEditSnapshotMeta={kind:"before"|"after"|"checkpoint";operationId?:string;operator?:string};
export type FolderEditSnapshot=FolderEditSnapshotMeta&{version:1;id:string;createdAt:string;projectId:string;files:Record<string,string>;mediaHashes?:Record<string,string>};
export function recordFolderEditSnapshot(root:string,project:FolderProject,meta:FolderEditSnapshotMeta):FolderEditSnapshot {
    if(!project.sourceFiles||path.resolve(project.root)!==path.resolve(root)||!stableId(project.project.id))throw Error("Validated project source bytes required for history snapshot");
    if(!["before","after","checkpoint"].includes(meta.kind))throw Error("Invalid history kind");
    const files:Record<string,string>=Object.create(null),objects=historyDir(root,"objects",true),commits=historyDir(root,"commits",true),seen=new Set<string>();
    for(const [file,text] of Object.entries(project.sourceFiles).sort(([a],[b])=>a.localeCompare(b))){
        if(!sourcePath(file)||seen.has(file.toLowerCase()))throw Error("Unsafe or duplicate authoring path: "+file);
        const bytes=Buffer.from(text,"utf8"),digest=sha(bytes);
        if(project.inputHashes[file]!==digest)throw Error("Authoring bytes differ from validated digest: "+file);
        publishExclusive(objects,digest,bytes,true);files[file]=digest;seen.add(file.toLowerCase());
    }
    if(!files["project.json"])throw Error("Missing project manifest in history snapshot");
    const mediaHashes:Record<string,string>=Object.create(null);
    for(const [file,digest] of Object.entries(project.inputHashes)){
        if(Object.hasOwn(files,file))continue;
        if(!file.split("/").every(safePart)||!hex(digest))throw Error("Invalid media digest entry");
        mediaHashes[file]=digest;
    }
    const data={version:1 as const,projectId:project.project.id,kind:meta.kind,...(meta.operationId?{operationId:meta.operationId}:{}),...(meta.operator?{operator:meta.operator}:{}),createdAt:new Date().toISOString(),files,mediaHashes};
    const snapshot={...data,id:sha(JSON.stringify(data))};
    publishExclusive(commits,snapshot.id+".json",Buffer.from(JSON.stringify(snapshot)),true);
    return snapshot;
}
export function readFolderEditSnapshot(root:string,id:string):FolderEditSnapshot {
    if(!hex(id))throw Error("Invalid history snapshot ID");
    const value=JSON.parse(readRegular(path.join(historyDir(root,"commits"),id+".json")).toString("utf8")) as FolderEditSnapshot;
    const {id:actualId,...payload}=value;
    if(actualId!==id||sha(JSON.stringify(payload))!==id||payload.version!==1||!stableId(payload.projectId)||!payload.files||Array.isArray(payload.files)||!["before","after","checkpoint"].includes(payload.kind))throw Error("History snapshot digest or metadata mismatch");
    const seen=new Set<string>();
    for(const [file,digest] of Object.entries(payload.files)){
        if(!sourcePath(file)||!hex(digest)||seen.has(file.toLowerCase()))throw Error("Invalid history source entry: "+file);
        seen.add(file.toLowerCase());
    }
    if(!Object.hasOwn(payload.files,"project.json"))throw Error("Missing history project manifest");
    for(const [file,digest] of Object.entries(payload.mediaHashes??{})){
        if(!file.split("/").every(safePart)||!hex(digest)||seen.has(file.toLowerCase()))throw Error("Invalid history media digest");
        seen.add(file.toLowerCase());
    }
    return value;
}
export function listFolderEditSnapshots(root:string):FolderEditSnapshot[]{
    const rootDir=checkedDir(root,[".canvas","history"]);
    if(!fs.lstatSync(path.join(rootDir,"edits"),{throwIfNoEntry:false}))return [];
    return fs.readdirSync(historyDir(root,"commits")).filter(x=>/^[a-f0-9]{64}\.json$/.test(x)).map(x=>readFolderEditSnapshot(root,x.slice(0,-5))).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id));
}

function objectBytes(root:string,digest:string){
    if(!hex(digest))throw Error("Invalid history object digest");
    const bytes=readRegular(path.join(historyDir(root,"objects"),digest));
    if(sha(bytes)!==digest)throw Error("History object digest mismatch: "+digest);
    return bytes;
}
export type MissingFolderRestorePlan={version:1;id:string;snapshotId:string;projectId:string;episodeId:string;missing:{path:string;sha256:string}[];preserved:{path:string;reason:"existing"|"identity-changed"}[];mediaSubmitted:false};
function planRestore(root:string,snapshotId:string,episodeId:string):MissingFolderRestorePlan{
    const snapshot=readFolderEditSnapshot(root,snapshotId);
    if(!stableId(episodeId))throw Error("Invalid stable episode ID");
    const getCurrent=(file:string)=>readRegular(resolveFolderPath(root,file));
    const getHistorical=(file:string)=>objectBytes(root,snapshot.files[file]);
    const currentProject=folderProjectSchema.parse(JSON.parse(getCurrent("project.json").toString("utf8")));
    const historicalProject=folderProjectSchema.parse(JSON.parse(getHistorical("project.json").toString("utf8")));
    if(currentProject.id!==snapshot.projectId||historicalProject.id!==snapshot.projectId||!currentProject.episodes.includes(episodeId)||!historicalProject.episodes.includes(episodeId))throw Error("Recovery project or episode identity mismatch");
    const base="episodes/"+episodeId,episodeFile=base+"/episode.json";
    const episode=folderEpisodeSchema.parse(JSON.parse(getCurrent(episodeFile).toString("utf8"))),historicEpisode=folderEpisodeSchema.parse(JSON.parse(getHistorical(episodeFile).toString("utf8")));
    if(episode.id!==episodeId||historicEpisode.id!==episodeId)throw Error("Recovery episode identity mismatch");
    const promptDir=checkedDir(root,["episodes",episodeId,"prompts"]);
    const currentMediaHashes=new Map<string,string>();
    const missing:MissingFolderRestorePlan["missing"]=[],preserved:MissingFolderRestorePlan["preserved"]=[],clipIds=new Set<string>();
    for(const sceneId of episode.scenes){
        const file=base+"/scenes/"+sceneId+".json",bytes=getCurrent(file),scene=folderSceneSchema.parse(JSON.parse(bytes.toString("utf8")));
        if(scene.id!==sceneId)throw Error("Recovery scene identity mismatch");
        const historicalScene=historicEpisode.scenes.includes(sceneId)&&hex(snapshot.files[file])?folderSceneSchema.parse(JSON.parse(getHistorical(file).toString("utf8"))):undefined;
        const same=(a:unknown,b:unknown)=>canonicalProduction(a)===canonicalProduction(b);
        const sceneContext=({shots,clips,...rest}:typeof scene)=>rest;
        const sceneIdentity=historicalScene?.id===scene.id&&same(sceneContext(scene),sceneContext(historicalScene))&&same(episode.defaults,historicEpisode.defaults);
        const assetsMatch=(clip:typeof scene.clips[number])=>{
            const ids=new Set<string>([...Object.keys(episode.defaults?.cast??{}),...Object.keys(scene.cast??{}),...Object.keys(clip.cast??{})]);
            for(const shot of scene.shots.filter(shot=>clip.shotIds.includes(shot.id))){
                for(const ref of [...shot.characters,...(shot.props??[]),...(shot.scene?[shot.scene]:[])])ids.add(ref.assetId);
            }
            for(const slot of clip.pictureOrder??[])ids.add(slot.assetId);
            for(const assetId of ids){
                const matches=Object.keys(snapshot.files).filter(p=>p===`assets/characters/${assetId}/asset.json`||p===`assets/scenes/${assetId}/asset.json`||p===`assets/props/${assetId}/asset.json`);
                if(matches.length!==1)return false;
                const target=matches[0];
                const assetBytes=getCurrent(target);
                if(snapshot.files[target]!==sha(assetBytes))return false;
                getHistorical(target);
                const asset=folderAssetSchema.parse(JSON.parse(assetBytes.toString("utf8")));
                if(asset.id!==assetId)return false;
                // Metadata alone cannot prove that the actual referenced bytes
                // were unchanged. Check every look conservatively; no copying.
                for(const look of Object.values(asset.looks)){
                    for(const picture of [look.portrait,look.fullbody,look.main]){
                        if(!picture)continue;
                        const relative=target.slice(0,-"asset.json".length)+picture;
                        const expected=snapshot.mediaHashes?.[relative];
                        if(!hex(expected))return false;
                        let digest=currentMediaHashes.get(relative);
                        if(!digest){digest=hashFolderFile(root,relative);currentMediaHashes.set(relative,digest);}
                        if(digest!==expected)return false;
                    }
                }
            }
            return true;
        };
        for(const clip of scene.clips){
            if(clipIds.has(clip.id.toLowerCase()))throw Error("Duplicate current Clip identity");clipIds.add(clip.id.toLowerCase());
            const relative=base+"/prompts/"+clip.id+".md",destination=path.join(promptDir,clip.id+".md"),stat=fs.lstatSync(destination,{throwIfNoEntry:false});
            if(stat){if(!stat.isFile()||stat.isSymbolicLink())throw Error("Unsafe restore target: "+relative);preserved.push({path:relative,reason:"existing"});continue;}
            const historicClip=historicalScene?.clips.find(c=>c.id===clip.id);
            const relevantShots=(s:typeof scene)=>clip.shotIds.map(id=>s.shots.find(shot=>shot.id===id));
            const exactIdentity=sceneIdentity&&historicClip&&same(clip,historicClip)&&same(relevantShots(scene),relevantShots(historicalScene!))&&assetsMatch(clip);
            if(!exactIdentity||!hex(snapshot.files[relative])){preserved.push({path:relative,reason:"identity-changed"});continue;}
            getHistorical(relative);missing.push({path:relative,sha256:snapshot.files[relative]});
        }
    }
    const payload={version:1 as const,snapshotId,projectId:snapshot.projectId,episodeId,missing,preserved,mediaSubmitted:false as const};
    return {...payload,id:sha(JSON.stringify(payload))};
}
export const previewFolderMissingRestore=planRestore;
export function applyFolderMissingRestore(root:string,plan:MissingFolderRestorePlan){
    return withFolderLock(root,"restore:"+plan.id,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished edit transaction must be resolved before restore");
        const current=planRestore(root,plan.snapshotId,plan.episodeId);
        const {id,...payload}=plan;
        if(current.id!==id||sha(JSON.stringify(payload))!==id)throw Error("Recovery preview changed; preview again");
        const dir=checkedDir(root,["episodes",plan.episodeId,"prompts"]);
        for(const entry of current.missing){
            const bytes=objectBytes(root,entry.sha256);
            if(checkedDir(root,["episodes",plan.episodeId,"prompts"])!==dir)throw Error("Recovery destination changed");
            publishExclusive(dir,path.basename(entry.path),bytes);
        }
        return {restored:current.missing.length,mediaSubmitted:false as const};
    });
}

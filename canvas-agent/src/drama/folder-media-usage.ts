import fs from "node:fs";
import path from "node:path";
import {folderExecutionHash} from "./folder-execution.js";
import { folderAssetRelativePath, hashFolderFile, readFolderProject, resolveFolderPath } from "./folder-project.js";

type Role="current-selection"|"asset-look"|"historical-take"|"retired-lineage"|"attempt-reference"|"migration-manifest"|"export-artifact";
type Reference={role:Role;owner:string;sha256?:string};
type Finding={path:string;reason:string};
type MediaRow={path:string;bytes:number;allocatedBytes:number|null;sha256?:string;physicalId:string;links:number;references:Reference[];classification:"protected"|"unknown";releasable:false};
const digest=(x:unknown):x is string=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const obj=(x:unknown):Record<string,any>=>x&&typeof x==="object"&&!Array.isArray(x)?x as Record<string,any>:{};
const mediaExt=/\.(mp4|webm|mov|mkv|avi|mp3|wav|flac|aac|m4a|ogg|png|jpe?g|webp|gif|bmp|tiff?|avif|heic)$/i;
const portable=(file:string)=>file.split("/").every(p=>p&&p!=="."&&p!==".."&&!/[<>:"/\\|?*\u0000-\u001f]/.test(p)&&!/[. ]$/.test(p));

/** Advisory, read-only inventory. No unreferenced pathname is declared
 * disposable: portable metadata cannot prove absence of an external editor,
 * an older export, or a still-running executor's reference. */
export function scanFolderMediaUsage(root:string){
    root=path.resolve(root);
    const rootStat=fs.lstatSync(root);
    if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw Error("Expected a regular project root");
    const findings:Finding[]=[],references=new Map<string,Reference[]>(),files=new Map<string,MediaRow>();
    let projectId:string|undefined;
    const findingKeys=new Set<string>();
    const flag=(file:string,reason:string)=>{const key=JSON.stringify([file,reason]);if(!findingKeys.has(key)){findings.push({path:file,reason});findingKeys.add(key);}};
    const ref=(file:unknown,role:Role,owner:string,sha256?:unknown)=>{
        if(typeof file!=="string"||!portable(file)){flag(owner,"Invalid or absent media path");return;}
        const entries=references.get(file)??[];
        entries.push({role,owner,...(digest(sha256)?{sha256}:{})});
        references.set(file,entries);
    };
    function readJson(file:string):unknown{
        try{return JSON.parse(fs.readFileSync(resolveFolderPath(root,file),"utf8"));}
        catch(err){flag(file,"Unreadable metadata: "+String(err));return null;}
    }
    function walk(dir:string,visit:(file:string,stat:fs.Stats)=>void,optional=false){
        const absolute=path.join(root,dir);
        try{
            let checked=root;
            for(const part of dir.split("/")){
                checked=path.join(checked,part);
                const parent=fs.lstatSync(checked,{throwIfNoEntry:false});
                if(!parent){if(!optional)flag(dir,"Directory missing");return;}
                if(parent.isSymbolicLink()||!parent.isDirectory()){flag(dir,"Unsafe directory or symbolic link; not traversed");return;}
            }
            const stat=fs.lstatSync(absolute,{throwIfNoEntry:false});
            if(!stat){if(!optional)flag(dir,"Directory missing");return;}
            if(stat.isSymbolicLink()||!stat.isDirectory()){flag(dir,"Unsafe directory or symbolic link; not traversed");return;}
            for(const entry of fs.readdirSync(absolute,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
                const file=dir+"/"+entry.name;
                if(!portable(file)){flag(file,"Unsafe pathname; not traversed");continue;}
                const st=fs.lstatSync(path.join(root,file));
                if(st.isSymbolicLink()){flag(file,"Symbolic link; not followed");continue;}
                if(st.isDirectory())walk(file,visit);
                else if(st.isFile())visit(file,st);
                else flag(file,"Nonregular filesystem entry; skipped");
            }
        }catch(err){flag(dir,"Directory scan failed: "+String(err));}
    }
    try{
        const project=readFolderProject(root,{includeSourceFiles:true});
        projectId=project.project.id;
        for(const asset of Object.values(project.assets)){
            for(const [lookId,look] of Object.entries(asset.looks)){
                for(const [field,value] of Object.entries(look)){
                    if(["portrait","fullbody","main","h3Reference"].includes(field)&&typeof value==="string"){
                        ref(folderAssetRelativePath(asset)+"/"+value,"asset-look",asset.id+"/"+lookId+"/"+field);
                    }
                }
            }
        }
        for(const ep of Object.values(project.episodes)){
            for(const [clipId,selection] of Object.entries(ep.selections))
                ref(selection.file,"current-selection",ep.id+"/"+clipId,selection.sha256);
            for(const scene of Object.values(ep.sceneRecords)){
                const lineage=scene.clipLineage;
                if(lineage===undefined)continue;
                if(!Array.isArray(lineage)){flag(ep.id+"/"+scene.id,"Invalid retired Clip lineage");continue;}
                for(const raw of lineage){
                    const row=obj(raw),owner=ep.id+"/"+scene.id+"/"+obj(row.sourceClip).id;
                    if(row.kind!=="split-clip"||row.version!==1||row.projectId!==project.project.id||
                        row.episodeId!==ep.id||row.sceneId!==scene.id||typeof obj(row.sourceClip).id!=="string"){
                        flag(owner,"Unverified retired Clip identity");continue;
                    }
                    if(row.selection)ref(obj(row.selection).file,"retired-lineage",owner,obj(row.selection).sha256);
                    if(Array.isArray(row.takes))for(const value of row.takes){const take=obj(value);ref(take.file,"retired-lineage",owner,take.sha256);}
                    else flag(owner,"Unverified retired Clip take list");
                }
            }
        }
    }catch(err){flag("project.json","Current project proof incomplete: "+String(err));}

    // Deliberately scan every portable history directory, even if a Clip has
    // since been split, removed, or is not in the active episode manifest.
    walk(".canvas/history",(file)=>{
        const match=/^\.canvas\/history\/([^/]+)\/([^/]+)\/(take|attempt)-([a-f0-9-]{36})\.json$/.exec(file);
        if(!match)return;
        const value=readJson(file);if(value===null)return;
        const row=obj(value),[,episodeId,clipId,kind,id]=match;
        if(row.version!==1||row.id!==id||row.kind!==kind||!projectId||row.projectId!==projectId){flag(file,"History record identity mismatch");return;}
        if(kind==="take"){
            if(row.episodeId!==episodeId||row.clipId!==clipId||!digest(row.sha256)){flag(file,"Invalid Take identity or digest");return;}
            ref(row.file,"historical-take",file,row.sha256);
        }else{
            const clip=obj(obj(row.input).clip);
            if(clip.episodeId!==episodeId||clip.clipId!==clipId||!Array.isArray(clip.references)||folderExecutionHash(row.input)!==row.inputHash){flag(file,"Invalid Attempt identity or references");return;}
            for(const value of clip.references){const reference=obj(value);ref(reference.file,"attempt-reference",file,reference.sha256);}
        }
    },true);
    // Migration copies include historical finals/release-only bytes not
    // necessarily present in a live selection. Preserve every manifest path
    // whose digest is recorded, even if its original storageKey is obsolete.
    if(fs.lstatSync(path.join(root,"migration.json"),{throwIfNoEntry:false})){
        const manifest=obj(readJson("migration.json"));
        const {receiptHash,...payload}=manifest;
        if(manifest.mode==="independent-copy"&&manifest.formatVersion===1&&receiptHash===folderExecutionHash(payload)){
            for(const [relative,sha256] of Object.entries(obj(manifest.files)))
                if(mediaExt.test(relative))ref(relative,"migration-manifest","migration.json",sha256);
        }else flag("migration.json","Invalid migration manifest receipt");
    }


    // Include recognized media files under all portable media/asset/export
    // storage; other types are deliberately not counted as known media.
    const scan=(file:string,stat:fs.Stats)=>{
        if(!mediaExt.test(file)&&!references.has(file))return;
        const physicalId=stat.ino!==0?stat.dev+":"+stat.ino:"path:"+file;
        const row:MediaRow={path:file,bytes:stat.size,allocatedBytes:Number.isFinite(stat.blocks)?stat.blocks*512:null,
            physicalId,links:stat.nlink,references:references.get(file)??[],classification:"unknown",releasable:false};
        if(file.startsWith("exports/"))row.references.push({role:"export-artifact",owner:file});
        try{
            row.sha256=hashFolderFile(root,file);
            const next=fs.lstatSync(path.join(root,file));
            if(next.dev!==stat.dev||next.ino!==stat.ino||next.size!==stat.size||next.mtimeMs!==stat.mtimeMs||next.ctimeMs!==stat.ctimeMs)
                throw Error("File changed during inventory");
        }catch(err){delete row.sha256;flag(file,String(err));}
        for(const reference of row.references)if(reference.sha256&&reference.sha256!==row.sha256)
            flag(file,"Recorded media digest mismatch: "+reference.owner);
        row.classification=row.references.length?"protected":"unknown";
        files.set(file,row);
    };
    const scannedRoots=["assets","media","exports","story","episodes",".canvas"];
    for(const dir of scannedRoots)walk(dir,scan,true);
    for(const entry of fs.readdirSync(root,{withFileTypes:true})){
        if(!mediaExt.test(entry.name))continue;
        if(entry.isSymbolicLink())flag(entry.name,"Symbolic link; not followed");
        else if(entry.isFile()&&portable(entry.name))scan(entry.name,fs.lstatSync(path.join(root,entry.name)));
    }
    for(const [file,refs] of references){
        if(files.has(file))continue;
        try{const absolute=resolveFolderPath(root,file);scan(file,fs.lstatSync(absolute));}
        catch{flag(file,"Referenced media missing or unsafe: "+refs.map(r=>r.owner).join(", "));}
    }
    const physical=new Map<string,MediaRow[]>(),content=new Map<string,MediaRow[]>();
    for(const row of files.values()){
        const same=physical.get(row.physicalId)??[];same.push(row);physical.set(row.physicalId,same);
        if(row.sha256){const identical=content.get(row.sha256)??[];identical.push(row);content.set(row.sha256,identical);}
    }
    // A protected hardlink also protects every alias of the inode.
    for(const group of physical.values())if(group.some(row=>row.references.length))for(const row of group)row.classification="protected";
    const rows=[...files.values()].sort((a,b)=>a.path.localeCompare(b.path));
    const unique=[...physical.values()].map(g=>g[0]);
    const duplicates=[...content].filter(([,g])=>g.length>1).map(([sha256,g])=>({sha256,paths:g.map(r=>r.path).sort(),distinctPhysicalFiles:new Set(g.map(r=>r.physicalId)).size}));
    return {readOnly:true as const,mediaSubmitted:false as const,deletedFiles:0 as const,isolatedFiles:0 as const,
        scannedRoots,proofComplete:findings.length===0,releaseProofComplete:false as const,files:rows,findings,duplicates,
        hardlinks:[...physical.values()].filter(g=>g.length>1||g[0].links>1).map(g=>({paths:g.map(r=>r.path).sort(),links:g[0].links,physicalId:g[0].physicalId})),
        summary:{files:rows.length,logicalBytes:rows.reduce((n,r)=>n+r.bytes,0),
            physicalFiles:unique.length,uniqueFileBytes:unique.reduce((n,r)=>n+r.bytes,0),
            allocatedBytes:unique.every(r=>r.allocatedBytes!==null)?unique.reduce((n,r)=>n+r.allocatedBytes!,0):null,
            protectedFiles:rows.filter(r=>r.classification==="protected").length,
            unknownFiles:rows.filter(r=>r.classification==="unknown").length,releasableBytes:0 as const},
        candidates:rows.filter(r=>r.classification==="unknown").map(r=>({path:r.path,bytes:r.bytes,releasable:false as const,reason:"No known portable reference; external references, executor state and retention intent are not proven"}))};
}

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { folderExecutionHash } from "@basketikun/canvas-agent/drama/folder-execution";
import { folderProjectSchema, hashFolderFile, resolveFolderPath, type FolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { reviewFolderDelivery } from "./folder-delivery.js";
import type { Stores } from "../stores/types.js";
import type { VideoConcatBackend } from "../engine-contract/video-concat.js";

export type FolderFinalRequest={episodeId:string;revision:string;attemptId:string;allowHistorical:boolean};
type Identity=Pick<FolderProject,"root"|"project">;
type FinalSource={clipId:string;file:string;sha256:string;durationMs:number;bytes:number;inputOutdated:boolean|null};
type FinalBasis={projectId:string;episodeId:string;revision:string;attemptId:string;scope:string;sources:FinalSource[]};
type FinalReceipt={version:1;taskId:string;basis:FinalBasis;file:string;sha256:string;bytes:number;durationMs:number};
const scopeOf=(p:Identity)=>folderExecutionHash([p.root,p.project.id]);
const taskIdOf=(p:Identity,r:Pick<FolderFinalRequest,"episodeId"|"revision"|"attemptId">)=>
    "folder-final-"+folderExecutionHash([scopeOf(p),r.episodeId,r.revision,r.attemptId]);
const isDigest=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const receiptPath=(id:string)=>"exports/"+id+".json";
const videoPath=(id:string)=>"exports/"+id+".mp4";
function assertExportDirectory(p:Identity){
    if(fs.realpathSync(p.root)!==p.root)throw Error("Unsafe project root");
    const manifest=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(p.root,"project.json"),"utf8")));
    if(manifest.id!==p.project.id)throw Error("Project identity changed; reopen");
    const dir=path.join(p.root,"exports"),st=fs.lstatSync(dir,{throwIfNoEntry:false});
    if(!st||!st.isDirectory()||st.isSymbolicLink())throw Error("Unsafe or missing export directory");
    return dir;
}

/** Publication relies on same-directory, exclusive hard links rather than
 * renaming over a prior export. Probe the exact destination before encoding;
 * removable FAT/exFAT volumes and some network filesystems cannot do this. */
function assertExportPublication(p:Identity){
    const dir=assertExportDirectory(p),token=randomUUID();
    const source=path.join(dir,"."+token+".export-probe"),target=source+".link";
    let created=false,linked=false;
    try{
        const fd=fs.openSync(source,"wx",0o600);
        created=true;
        try{fs.writeFileSync(fd,"folder-export-publication");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        fs.linkSync(source,target);linked=true;
    }catch(error){
        const code=(error as NodeJS.ErrnoException).code??"unknown";
        throw Error("Export destination cannot safely publish new files ("+code+"). Choose a writable filesystem supporting hard links; no new composition was started.",{cause:error});
    }finally{
        if(linked)fs.unlinkSync(target);
        if(created)fs.unlinkSync(source);
    }
}

/** Explicit CPU-only export. The selected media are frozen by digest in the
 * existing MediaStore/concat task; the file project remains the authoring
 * authority. No final selection, auto generation, or implicit composition. */
export async function startFolderFinalExport(p:FolderProject,r:FolderFinalRequest,stores:Stores,concat:VideoConcatBackend){
    const id=taskIdOf(p,r);
    assertExportDirectory(p);
    // Recover an already portable export or an accepted original attempt,
    // even if the formal project was edited after its submission.
    const prior=readFinalReceipt(p,r);
    if(prior){checkFinalFile(p,prior);return {taskId:id,status:"succeeded" as const,receipt:prior};}
    const existing=stores.tasks.get(id);
    if(existing){
        if(existing.kind!=="video-concat")throw Error("Invalid export task");
        assertBasis(p,r,existing.params.folderFinalBasis);
        return {taskId:id,status:existing.status};
    }
    if(stores.tasks.getTombstone(id))throw Error("Original export task history was pruned; create a new explicit attempt");
    const plan=await reviewFolderDelivery(p,r);
    const sources:FinalSource[]=[],videos:string[]=[];
    for(const segment of plan.segments){
        const m=segment.media;
        if(!m?.sha256||!m.durationMs||!m.bytes)throw Error("Missing measured source video");
        videos.push("video:folder-export-input-"+folderExecutionHash([scopeOf(p),m.sha256,m.mimeType]));
        sources.push({clipId:segment.clipId,file:m.storageKey,sha256:m.sha256,durationMs:m.durationMs,bytes:m.bytes,inputOutdated:segment.inputOutdated});
    }
    const basis:FinalBasis={projectId:p.project.id,episodeId:r.episodeId,scope:scopeOf(p),revision:r.revision,attemptId:r.attemptId,sources};
    const input={videos,durations:sources.map(s=>s.durationMs/1000)};
    // Do not await anything between checking and reserving this original
    // task. Concurrent retries observe the same queued preparation.
    const raced=stores.tasks.get(id);
    if(raced){
        if(raced.kind!=="video-concat"||!isDeepStrictEqual(raced.params.folderFinalBasis,basis))throw Error("Export receipt identity mismatch");
        return {taskId:id,status:raced.status};
    }
    assertExportPublication(p);
    const accepted=stores.tasks.create(id,"video-concat",input,{output:"",longEdge:"auto",layout:"sequence",folderFinalBasis:basis});
    if(accepted.kind!=="video-concat"||!isDeepStrictEqual(accepted.input,input)||!isDeepStrictEqual(accepted.params.folderFinalBasis,basis))throw Error("Export receipt identity mismatch");
    try{
        for(const [i,segment] of plan.segments.entries()){
            const m=segment.media!,key=videos[i],prior=stores.media.meta(key);
            if(stores.tasks.get(id)?.status!=="queued")throw Error("Export preparation stopped");
            if(!prior||prior.sha256!==m.sha256||prior.bytes!==m.bytes||prior.mimeType!==m.mimeType||!fs.existsSync(prior.filePath)){
                await stores.media.storeStream(fs.createReadStream(resolveFolderPath(p.root,m.storageKey)),{
                    storageKey:key,category:"input",mimeType:m.mimeType,name:path.basename(m.storageKey),
                    expectedSha256:m.sha256!,durationMs:m.durationMs,width:m.width,height:m.height,
                });
            }
        }
        if(stores.tasks.get(id)?.status!=="queued")throw Error("Export preparation stopped");
        const task=await concat.run(videos,"","auto",id,undefined,"sequence",input.durations);
        return {taskId:id,status:task.status};
    }catch(error){
        if(stores.tasks.get(id)?.status==="queued")stores.tasks.update(id,{status:"failed",error:error instanceof Error?error.message:String(error)});
        throw error;
    }
}
function assertBasis(p:Identity,r:Pick<FolderFinalRequest,"episodeId"|"revision"|"attemptId">,value:unknown): asserts value is FinalBasis {
    const b=value as FinalBasis|undefined;
    if(!b||b.projectId!==p.project.id||b.scope!==scopeOf(p)||b.episodeId!==r.episodeId||b.revision!==r.revision||b.attemptId!==r.attemptId||!Array.isArray(b.sources)||!b.sources.length)
        throw Error("Export receipt identity mismatch");
}
function readFinalReceipt(p:Identity,r:Pick<FolderFinalRequest,"episodeId"|"revision"|"attemptId">):FinalReceipt|undefined{
    const id=taskIdOf(p,r),relative=receiptPath(id);
    if(!fs.lstatSync(path.join(p.root,relative),{throwIfNoEntry:false}))return;
    const value=JSON.parse(fs.readFileSync(resolveFolderPath(p.root,relative),"utf8")) as FinalReceipt;
    assertBasis(p,r,value.basis);
    if(value.version!==1||value.taskId!==id||value.file!==videoPath(id)||!isDigest(value.sha256)||!Number.isSafeInteger(value.bytes)||value.bytes<=0||!Number.isFinite(value.durationMs)||value.durationMs<=0)throw Error("Invalid portable export receipt");
    return value;
}
function checkFinalFile(p:Identity,receipt:FinalReceipt){
    const file=resolveFolderPath(p.root,receipt.file);
    if(fs.statSync(file).size!==receipt.bytes||hashFolderFile(p.root,receipt.file)!==receipt.sha256)throw Error("Portable final video no longer matches its receipt");
    return file;
}
async function publishNew(p:Identity,relative:string,write:(temp:string)=>Promise<void>,verify:()=>void){
    const dir=assertExportDirectory(p),temp=path.join(dir,"."+randomUUID()+".tmp"),dest=path.join(p.root,relative);
    try{
        if(!fs.lstatSync(dest,{throwIfNoEntry:false})){
            await write(temp);
            const fd=fs.openSync(temp,"r+");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            assertExportDirectory(p);
            try{fs.linkSync(temp,dest);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
            if(process.platform!=="win32"){const fd=fs.openSync(dir,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
        }
        verify();
    }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}
/** Portable publication is separate from successful FFmpeg completion.
 * Idempotent status recovery copies only the proven result, never re-encodes. */
export async function folderFinalStatus(p:Identity,r:Pick<FolderFinalRequest,"episodeId"|"revision"|"attemptId">,stores:Stores){
    assertExportDirectory(p);
    const taskId=taskIdOf(p,r),prior=readFinalReceipt(p,r);
    if(prior){
        // The full digest is checked before download; status does not scan
        // potentially gigabytes on every poll.
        if(fs.statSync(resolveFolderPath(p.root,prior.file)).size!==prior.bytes)throw Error("Portable final video size changed");
        return {taskId,status:"succeeded" as const,receipt:prior};
    }
    const task=stores.tasks.get(taskId);
    if(!task){if(stores.tasks.getTombstone(taskId))throw Error("Original export history was pruned");return {taskId,status:"not_submitted" as const};}
    if(task.kind!=="video-concat")throw Error("Invalid export task");
    const basis=task.params.folderFinalBasis;assertBasis(p,r,basis);
    if(task.status!=="succeeded")return {taskId,status:task.status,progress:task.progress,error:task.error};
    const proof=task.result?.technicalVerification as {sha256?:string;durationMs?:number}|undefined;
    const media=task.result?.media as {storageKey?:string}|undefined;
    const archive=media?.storageKey?stores.media.meta(media.storageKey):null;
    if(!archive||archive.mimeType!=="video/mp4"||!proof||!isDigest(proof.sha256)||proof.sha256!==archive.sha256||!proof.durationMs||proof.durationMs!==archive.durationMs)throw Error("Final MP4 does not have a verified archive receipt");
    const receipt:FinalReceipt={version:1,taskId,basis,file:videoPath(taskId),sha256:proof.sha256,bytes:archive.bytes,durationMs:proof.durationMs};
    await publishNew(p,receipt.file,temp=>fs.promises.copyFile(archive.filePath,temp,fs.constants.COPYFILE_EXCL).then(async()=>{
        if(hashFolderFile(p.root,"exports/"+path.basename(temp))!==receipt.sha256)throw Error("Final archive changed before portable copy");
    }),()=>{checkFinalFile(p,receipt);});
    await publishNew(p,receiptPath(taskId),temp=>fs.promises.writeFile(temp,JSON.stringify(receipt,null,2)+"\n",{flag:"wx",mode:0o600}),()=>{
        if(!isDeepStrictEqual(readFinalReceipt(p,r),receipt))throw Error("Conflicting portable export receipt");
    });
    return {taskId,status:"succeeded" as const,receipt};
}
export function folderFinalDownload(p:Identity,r:Pick<FolderFinalRequest,"episodeId"|"revision"|"attemptId">){
    assertExportDirectory(p);const receipt=readFinalReceipt(p,r);
    if(!receipt)throw Error("No verified portable export");
    return checkFinalFile(p,receipt);
}

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { hashFolderFile, resolveFolderPath, folderBoundarySchema, folderIdSchema, type FolderProject } from "./folder-project.js";
import { compileFolderPrompt,type FolderClipReferences } from "./folder-references.js";
import { canonicalProduction } from "./production-canonical.js";
import { mapH3PromptOutsideDialogue } from "../canvas/h3-subject-map.js";

const id=folderIdSchema;
const uuid=z.string().uuid();
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const file=z.string().regex(/^media\/videos\/[A-Za-z0-9][A-Za-z0-9_.-]*\.(mp4|webm)$/i);
export const folderExecutionHash=(value:unknown)=>createHash("sha256").update(canonicalProduction(value)).digest("hex");
const pictureSchema=z.object({picture:z.number().int().positive(),assetId:id,lookId:id,purpose:z.string(),role:z.string(),file:z.string(),sha256:sha,name:z.string(),kind:z.string(),shotIds:z.array(id)}).strict();
const clipInputSchema=z.object({episodeId:id,clipId:id,sceneId:id,sourcePrompt:z.string(),compiledPrompt:z.string(),subtitleFps:z.tuple([z.number().int().positive(),z.number().int().positive()]).optional(),shots:z.array(z.record(z.string(),z.unknown())),incomingBoundary:folderBoundarySchema.optional(),seconds:z.number().positive().max(15),savedVideoSize:z.string().regex(/^[1-9]\d*x[1-9]\d*$/).optional(),references:z.array(pictureSchema),warnings:z.array(z.string())}).strict();
export const folderExecutionInputSchema=z.object({clip:clipInputSchema,model:z.string().min(1),size:z.string().regex(/^[1-9]\d*x[1-9]\d*$/).optional(),workflowRevision:z.string().regex(/^v1:[a-f0-9]{64}$/),engineModel:z.string().min(1),channelId:z.string().min(1),routeHash:sha,tailFrame:z.object({fromClipId:id,sourceTakeId:uuid,sourceFile:file,sourceSha256:sha,sourceSelectionVersion:sha,sourceInputHash:sha,artifactSha256:sha,captureMethod:z.literal("last-decoded-v1"),slot:z.literal("first_frame")}).strict().optional()}).strict();
export type FolderExecutionInput=z.infer<typeof folderExecutionInputSchema>;
const attemptSchema=z.object({version:z.literal(1),kind:z.literal("attempt"),id:uuid,projectId:id,scope:sha,taskId:z.string().regex(/^folder-video-[a-f0-9]{64}$/),createdAt:z.string(),inputHash:sha,input:folderExecutionInputSchema,useSavedModel:z.literal(true).optional(),selectIfUnchanged:z.object({selectionVersion:sha}).strict().optional()}).strict();
const takeSchema=z.object({version:z.literal(1),kind:z.literal("take"),id:uuid,projectId:id,episodeId:id,clipId:id,createdAt:z.string(),file,sha256:sha,source:z.enum(["local","execution"]),inherited:z.object({episodeId:id,takeId:uuid,recordHash:sha,attemptId:uuid.optional(),taskId:z.string().optional()}).strict().optional(),refinement:z.object({workspaceId:z.string().min(1),nodeId:z.string().min(1),segmentId:z.string().min(1),taskId:z.string().min(1),logId:z.string().min(1),storageKey:z.string().min(1),durationMs:z.number().positive(),model:z.string(),prompt:z.string().optional(),seedHash:sha,inputs:z.object({prompt:z.string().optional(),model:z.string(),size:z.string().regex(/^[1-9]\d*x[1-9]\d*$/).optional(),references:z.array(z.object({id:z.string().optional(),sha256:sha,usage:z.string(),role:z.string().optional(),storageKey:z.string().optional()}).strict()).optional()}).strict().optional()}).strict().optional(),legacy:z.object({type:z.enum(["generation","take","release","selected"]),version:z.number().optional(),taskId:z.string().nullable().optional(),logId:z.string().nullable().optional(),generationLogId:z.unknown().optional(),createdAt:z.string().optional(),inputOutdated:z.boolean().optional(),folderBasis:sha.optional(),takeVersion:z.number().optional(),provenance:z.unknown().optional()}).optional(),taskId:z.string().optional(),attemptId:uuid.optional(),inputHash:sha.optional(),engineTaskId:z.string().optional(),requestId:z.string().optional(),actualReferences:z.array(z.object({sha256:sha,slot:z.string()}).strict()).optional()}).strict().superRefine((v,ctx)=>{
    if(v.inherited&&(v.source!=="local"||v.refinement||v.legacy))ctx.addIssue({code:"custom",message:"Inherited evidence must keep its original receipt identity"});
    if(v.refinement&&(v.source!=="local"||v.legacy))ctx.addIssue({code:"custom",message:"Refinement provenance is separate from folder execution and legacy imports"});
    if(v.source==="execution"&&(v.legacy||!v.taskId||!v.attemptId||!v.inputHash||!v.engineTaskId||!v.requestId||!v.actualReferences))ctx.addIssue({code:"custom",message:"Execution take requires exact task evidence"});
    if(v.source==="local"&&(v.taskId||v.attemptId||v.inputHash||v.engineTaskId||v.requestId||v.actualReferences))ctx.addIssue({code:"custom",message:"Local media cannot claim execution evidence"});
});
export type FolderAttempt=z.infer<typeof attemptSchema>;
export type FolderTake=z.infer<typeof takeSchema>;
export type FolderHistoryRecord=FolderAttempt|FolderTake;

export function folderClipInput(project:FolderProject,episodeId:string,clipId:string,resolved?:readonly FolderClipReferences[]){
    const ep=Object.hasOwn(project.episodes,episodeId)?project.episodes[episodeId]:undefined;
    const scene=ep&&Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId));
    const clip=scene?.clips.find(c=>c.id===clipId);
    if(!ep||!scene||!clip)throw Error("Unknown folder Clip: "+episodeId+"/"+clipId);
    const compiled=compileFolderPrompt(project,episodeId,clipId,resolved);
    if(!compiled.compiledPrompt.trim())throw Error("Clip prompt is empty");
    // A legacy numbered tag is preserved by the authoring compiler but cannot
    // reference an absent picture in an actual execution request.
    mapH3PromptOutsideDialogue(compiled.compiledPrompt,part=>{
        for(const match of part.matchAll(/<Picture\s*(\d+)>/giu))if(Number(match[1])<1||Number(match[1])>compiled.references.length)throw Error("Prompt refers to an absent Picture "+match[1]);
        return part;
    });
    const shots=clip.shotIds.map(s=>scene.shots.find(row=>row.id===s)!);
    const incoming=ep.boundaries?.filter(b=>b.to===clipId);
    const savedSize=clip.videoSize??ep.defaults?.videoSize??project.project.videoSize;
    return clipInputSchema.parse({episodeId,clipId,sceneId:scene.id,sourcePrompt:ep.prompts[clipId],compiledPrompt:compiled.compiledPrompt,...(ep.fps_num!==undefined||ep.fps_den!==undefined?{subtitleFps:[ep.fps_num??24,ep.fps_den??1]}:{}),shots,...(incoming?.length===1?{incomingBoundary:incoming[0]}:{}),seconds:shots.reduce((sum,s)=>sum+s.duration,0),...(savedSize?{savedVideoSize:savedSize}:{}),references:compiled.references,warnings:compiled.warnings});
}

function historyDir(root:string,episodeId:string,clipId:string,create=false){
    id.parse(episodeId);id.parse(clipId);
    let dir=path.resolve(root);
    for(const [index,part] of ["",".canvas","history",episodeId,clipId].entries()){
        if(part)dir=path.join(dir,part);
        let stat=fs.lstatSync(dir,{throwIfNoEntry:false});
        if(!stat&&create&&index>=3){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}stat=fs.lstatSync(dir);}
        if(!stat)return undefined;
        if(!stat.isDirectory()||stat.isSymbolicLink())throw Error("Unsafe folder history directory");
    }
    return dir;
}
export function readFolderHistory(project:FolderProject,episodeId:string,clipId:string){
    // History is also available when an edited prompt no longer compiles.
    const ep=Object.hasOwn(project.episodes,episodeId)?project.episodes[episodeId]:undefined;
    if(!ep||!Object.hasOwn(ep.prompts,clipId))throw Error("Unknown folder Clip");
    return readFolderHistoryLocation(project,episodeId,clipId,ep.splitHistory?.[clipId]);
}
function readFolderHistoryLocation(project:FolderProject,episodeId:string,clipId:string,origin?:{episodeId:string;records:Record<string,string>}){
    const dir=historyDir(project.root,episodeId,clipId);
    const attempts:FolderAttempt[]=[],takes:FolderTake[]=[];
    for(const entry of dir?fs.readdirSync(dir,{withFileTypes:true}):[]){
        const match=/^(attempt|take)-([a-f0-9-]{36})\.json$/.exec(entry.name);
        if(!match)continue;
        if(!entry.isFile()||entry.isSymbolicLink())throw Error("Unsafe folder history entry");
        const relative=".canvas/history/"+episodeId+"/"+clipId+"/"+entry.name;
        const raw=JSON.parse(fs.readFileSync(resolveFolderPath(project.root,relative),"utf8"));
        if(match[1]==="attempt"){
            const row=attemptSchema.parse(raw);
            if(row.id!==match[2]||row.projectId!==project.project.id||row.input.clip.episodeId!==episodeId||row.input.clip.clipId!==clipId||folderExecutionHash(row.input)!==row.inputHash)throw Error("Folder attempt identity or digest mismatch");
            attempts.push(row);
        }else{
            const row=takeSchema.parse(raw);
            if(row.inherited||row.id!==match[2]||row.projectId!==project.project.id||row.episodeId!==episodeId||row.clipId!==clipId)throw Error("Folder take identity mismatch");
            takes.push(row);
        }
    }
    for(const take of takes)if(take.source==="execution"){
        const attempt=attempts.find(a=>a.id===take.attemptId);
        if(!attempt||attempt.taskId!==take.taskId||attempt.inputHash!==take.inputHash)throw Error("Folder take has no matching attempt");
    }
    if(origin){
        if(origin.episodeId===episodeId)throw Error("Invalid inherited history origin");
        const original=readFolderHistoryLocation(project,origin.episodeId,clipId);
        const originalRows=[...original.attempts,...original.takes];
        const pinned=originalRows.filter(row=>Object.hasOwn(origin.records,row.kind+"-"+row.id));
        if(pinned.length!==Object.keys(origin.records).length||pinned.some(row=>folderExecutionHash(row)!==origin.records[row.kind+"-"+row.id]))throw Error("Original split history receipts changed");
        for(const row of pinned.filter((row):row is FolderTake=>row.kind==="take")){
            if(takes.some(t=>t.id===row.id))throw Error("Split history take identity collision");
            // The original record remains immutable and is not a new engine
            // submission. Expose its exact selected media as inherited local
            // evidence; historical source/attempt identity is explicit.
            takes.push(takeSchema.parse({version:1,kind:"take",id:row.id,projectId:row.projectId,episodeId,clipId,createdAt:row.createdAt,file:row.file,sha256:row.sha256,source:"local",
                inherited:{episodeId:origin.episodeId,takeId:row.id,recordHash:origin.records["take-"+row.id],...(row.attemptId?{attemptId:row.attemptId}:{}),...(row.taskId?{taskId:row.taskId}:{})}}));
        }
    }
    const order=(a:FolderHistoryRecord,b:FolderHistoryRecord)=>b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id);
    return {attempts:attempts.sort(order),takes:takes.sort(order)};
}
/** Portable current-tail comparison. It verifies exact archived selection
 * identity and frozen predecessor authoring recursively; Backend separately
 * authenticates the original engine receipt before actual transport. */
export function folderTailBasisMatches(project:FolderProject,input:FolderExecutionInput,resolved?:readonly FolderClipReferences[],seen=new Set<string>()):boolean{
    try{
        const {episodeId,clipId}=input.clip;
        if(seen.has(clipId))return false;
        seen.add(clipId);
        const ep=project.episodes[episodeId],incoming=ep.boundaries?.filter(b=>b.to===clipId),boundary=incoming?.length===1?incoming[0]:undefined;
        const tail=input.tailFrame;
        if(!boundary?.tailFrame)return !tail&&!incoming?.some(b=>b.tailFrame);
        if(!tail||boundary.from!==tail.fromClipId||boundary.motionContext||boundary.videoContinuation)return false;
        const selected=ep.selections[tail.fromClipId];
        if(!selected||selected.takeId!==tail.sourceTakeId||selected.file!==tail.sourceFile||
            selected.sha256!==tail.sourceSha256||project.inputHashes[selected.file]!==tail.sourceSha256||
            folderExecutionHash([project.project.id,episodeId,tail.fromClipId,selected,project.inputHashes[selected.file]??null])!==tail.sourceSelectionVersion)return false;
        const history=readFolderHistory(project,episodeId,tail.fromClipId);
        const take=history.takes.find(t=>t.id===selected.takeId&&t.source==="execution"&&t.sha256===selected.sha256&&t.file===selected.file);
        const attempt=take&&history.attempts.find(a=>a.id===take.attemptId&&a.inputHash===tail.sourceInputHash);
        if(!attempt||!take)return false;
        const expected=[...attempt.input.clip.references.map(r=>r.sha256),...(attempt.input.tailFrame?[attempt.input.tailFrame.artifactSha256]:[])];
        if(folderExecutionHash(take.actualReferences?.map(r=>r.sha256))!==folderExecutionHash(expected)||attempt.input.tailFrame&&take.actualReferences?.at(-1)?.slot!=="first_frame")return false;
        const scoped=resolved?.filter(r=>r.episodeId===episodeId&&r.clipId===tail.fromClipId);
        return folderExecutionHash(folderClipInput(project,episodeId,tail.fromClipId,scoped))===folderExecutionHash(attempt.input.clip)&&folderTailBasisMatches(project,attempt.input,resolved,seen);
    }catch{return false;}
}
function fsyncDir(dir:string){if(process.platform==="win32")return;const fd=fs.openSync(dir,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
/** Publish only a complete new file, never replace a receipt or video. */
function publishNew(temp:string,dest:string){
    try{fs.linkSync(temp,dest);fsyncDir(path.dirname(dest));return true;}
    catch(e){if((e as NodeJS.ErrnoException).code==="EEXIST")return false;throw e;}
}
export function appendFolderHistory(project:FolderProject,record:FolderHistoryRecord){
    const row=record.kind==="attempt"?attemptSchema.parse(record):takeSchema.parse(record),ep=row.kind==="attempt"?row.input.clip.episodeId:row.episodeId,clip=row.kind==="attempt"?row.input.clip.clipId:row.clipId;
    if(row.projectId!==project.project.id||row.kind==="take"&&row.inherited)throw Error("Folder history project mismatch");
    readFolderHistory(project,ep,clip);
    const dir=historyDir(project.root,ep,clip,true)!;
    const dest=path.join(dir,row.kind+"-"+row.id+".json"),temp=path.join(dir,"."+randomUUID()+".tmp");
    try{
        const fd=fs.openSync(temp,"wx",0o600);
        try{fs.writeFileSync(fd,JSON.stringify(row,null,2)+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        if(!publishNew(temp,dest)){
            const old=JSON.parse(fs.readFileSync(resolveFolderPath(project.root,".canvas/history/"+ep+"/"+clip+"/"+path.basename(dest)),"utf8"));
            if(canonicalProduction(old)!==canonicalProduction(row))throw Error("Folder history identity already used");
        }
    }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
    return row;
}
/** Immutable bytes in the portable media directory. A crashed copy never
 * publishes partial media, and replay reuses the exact digest. */
export function importFolderVideo(root:string,source:string,expectedSha256:string,extension:"mp4"|"webm"){
    sha.parse(expectedSha256);
    const rootStat=fs.lstatSync(root);if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw Error("Unsafe folder media root");
    const relative="media/videos/"+expectedSha256+"."+extension,absolute=path.join(root,relative);
    for(const part of ["media","media/videos"]){const s=fs.lstatSync(path.join(root,part));if(!s.isDirectory()||s.isSymbolicLink())throw Error("Unsafe folder media directory");}
    if(fs.lstatSync(absolute,{throwIfNoEntry:false})){
        if(hashFolderFile(root,relative)!==expectedSha256)throw Error("Existing archive media digest mismatch");
        return relative;
    }
    const temp=path.join(root,"media/videos/."+randomUUID()+".tmp"),tempRel="media/videos/"+path.basename(temp);
    try{
        fs.copyFileSync(source,temp,fs.constants.COPYFILE_EXCL);
        if(hashFolderFile(root,tempRel)!==expectedSha256)throw Error("Source video changed before portable archive");
        // Windows FlushFileBuffers requires a writable handle even for an already copied file.
        const fd=fs.openSync(temp,"r+");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        publishNew(temp,absolute);
        if(hashFolderFile(root,relative)!==expectedSha256)throw Error("Portable video digest mismatch");
        return relative;
    }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}
export function preserveFolderSelection(project:FolderProject,episodeId:string,clipId:string):FolderTake|undefined {
    const old=project.episodes[episodeId]?.selections[clipId];
    if(!old)return;
    const digest=hashFolderFile(project.root,old.file);
    if(old.sha256&&old.sha256!==digest)throw Error("Selected video digest changed");
    const history=readFolderHistory(project,episodeId,clipId);
    const known=history.takes.find(t=>t.file===old.file&&t.sha256===digest);
    if(known)return known;
    const extension=path.extname(old.file).toLowerCase();
    if(![".mp4",".webm"].includes(extension))throw Error("Selected video needs MP4 or WebM format");
    const copied=importFolderVideo(project.root,resolveFolderPath(project.root,old.file),digest,extension.slice(1) as "mp4"|"webm");
    const previous=history.takes.find(t=>t.file===copied&&t.sha256===digest);
    if(previous)return previous;
    const take:FolderTake={version:1,kind:"take",id:randomUUID(),projectId:project.project.id,episodeId,clipId,createdAt:new Date().toISOString(),file:copied,sha256:digest,source:"local"};
    appendFolderHistory(project,take);return take;
}

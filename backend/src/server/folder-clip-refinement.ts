import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Stores} from "../stores/index.js";
import {readFolderProject,resolveFolderPath,folderSavedVideoModel,hashFolderFile,type FolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {appendFolderHistory,folderClipInput,folderExecutionHash,importFolderVideo,preserveFolderSelection,readFolderHistory,type FolderTake} from "@basketikun/canvas-agent/drama/folder-execution";
import {folderSelectionVersion,folderSelectionCommitted,selectFolderVideo,FolderEditConflict} from "@basketikun/canvas-agent/drama/folder-transactions";
import {createH3NodeMetadata,isH3NodeType} from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import {selectedVideoArchiveDigest} from "../canvas/archived-media-digest.js";
import {h3Defaults,H3_DEFAULT_SELECTED_VIDEO_MODEL} from "../canvas/h3-run-input.js";
import {probeMedia} from "../engine-contract/media-tools.js";

const key=z.string().min(1),sha=z.string().regex(/^[a-f0-9]{64}$/);
const target=z.object({episodeId:key,clipId:key}).strict();
const scope=target.extend({workspaceId:key});
const adopt=scope.extend({candidateId:sha,expectedSelectionVersion:sha,expectedInputHash:sha,operationId:z.string().uuid()});
type Target=z.infer<typeof target>;
type Session={root:string;projectId:string;token:string};
type Workspace=Target&{workspaceId:string;nodeId:string;segmentId:string;seedHash:string};
type Candidate={id:string;nodeId:string;segmentId:string;logId:string;taskId:string;storageKey:string;sha256:string;durationMs:number|null;model:string;prompt?:string;createdAt:string};
const obj=(value:unknown):Record<string,any>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,any>:{};
const list=(value:unknown):Record<string,any>[]=>Array.isArray(value)?value.map(obj):[];

export class FolderClipRefinement {
    private opened=new Map<string,string>();
    constructor(private readonly stores:Stores){}
    private project(session:Session){
        const p=readFolderProject(session.root);
        if(p.project.id!==session.projectId)throw Error("文件工程身份已变化");
        return p;
    }
    private model(p:FolderProject,t:Target){
        const defaults=h3Defaults(this.stores.settings);
        return folderSavedVideoModel(p,t.episodeId,t.clipId)??(typeof defaults.selectedVideoModel==="string"&&defaults.selectedVideoModelEnabled!==false?defaults.selectedVideoModel:H3_DEFAULT_SELECTED_VIDEO_MODEL);
    }
    private basis(p:FolderProject,t:Target){
        return folderExecutionHash([folderExecutionHash(folderClipInput(p,t.episodeId,t.clipId)),this.model(p,t)]);
    }
    private nodes(w:Workspace){
        const p=this.stores.projects.get(w.workspaceId);
        if(!p||p.episodeId||!Array.isArray(p.nodes))throw Error("实验画布不存在或已绑定分集");
        return list(p.nodes);
    }
    private candidates(w:Workspace):Candidate[]{
        const nodes=this.nodes(w),out:Candidate[]=[];
        // Only completed original H3 child tasks with an exact canvas/log receipt are candidates.
        // Do not infer ownership from result filenames or user-editable canvas metadata.
        for(let offset=0;;offset+=200){
            const logs=this.stores.logs.list({projectId:w.workspaceId,status:"success",limit:200,offset});
            for(const log of logs){
                const node=nodes.find(n=>n.id===log.nodeId&&isH3NodeType(n.type));
                if(!node||!log.segmentId||!log.runtimeTaskId||!list(node.metadata?.segments).some(s=>s.id===log.segmentId))continue;
                const task=this.stores.tasks.get(log.runtimeTaskId);
                if(!task||task.kind!=="canvas-video"||task.status!=="succeeded")continue;
                const binding=obj(obj(task.input.params).canvasBinding??task.params.canvasBinding);
                if(binding.projectId!==w.workspaceId||binding.nodeId!==log.nodeId||binding.segmentId!==log.segmentId||binding.generationLogId!==log.id)continue;
                for(const output of log.outputs){
                    const storageKey=typeof output.storageKey==="string"?output.storageKey:"";
                    if(!storageKey||!list(task.result?.media).some(m=>m.storageKey===storageKey))continue;
                    const media=this.stores.media.meta(storageKey);
                    if(!media||!media.sha256||!["video/mp4","video/webm"].includes(media.mimeType)||selectedVideoArchiveDigest(media)!==media.sha256)continue;
                    const id=folderExecutionHash([w.workspaceId,log.nodeId,log.segmentId,task.id,log.id,storageKey,media.sha256]);
                    out.push({id,nodeId:log.nodeId!,segmentId:log.segmentId,logId:log.id,taskId:task.id,storageKey,sha256:media.sha256,
                        durationMs:media.durationMs??null,model:log.model??"",prompt:log.prompt,createdAt:log.finishedAt??log.updatedAt});
                }
            }
            if(logs.length<200)break;
        }
        return out;
    }
    async run(session:Session,action:"open"|"candidates"|"adopt",body:unknown){
        const input=action==="open"?target.parse(body):action==="candidates"?scope.parse(body):adopt.parse(body);
        const t={episodeId:input.episodeId,clipId:input.clipId};
        const {settings,projects,media}=this.stores;
        const id="clip-refinement:"+folderExecutionHash([session.root,session.projectId,t]);
        const initial=this.project(session);
        const load=()=>settings.get(id) as Workspace|undefined;
        const describe=(w:Workspace,p:FolderProject)=>({...w,inputHash:this.basis(p,t),selectionVersion:folderSelectionVersion(p,t.episodeId,t.clipId)});
        if(action==="open"){
            let w=load();
            if(w&&projects.get(w.workspaceId)){
                this.nodes(w);
                this.opened.set(w.workspaceId,session.token);
                return describe(w,initial);
            }
            const clip=folderClipInput(initial,t.episodeId,t.clipId),seedHash=this.basis(initial,t);
            const workspaceId=randomUUID(),nodeId=randomUUID(),segmentId=randomUUID();
            const referenceBindings=clip.references.map((r,i)=>{
                const bytes=fs.readFileSync(resolveFolderPath(initial.root,r.file));
                const ext=path.extname(r.file).toLowerCase();
                const mimeType=ext===".png"?"image/png":ext===".jpg"||ext===".jpeg"?"image/jpeg":ext===".webp"?"image/webp":"";
                if(!mimeType)throw Error("参考图格式不受支持");
                const archived=media.store(bytes,{name:path.basename(r.file),mimeType,category:"input"});
                if(archived.sha256!==r.sha256)throw new FolderEditConflict([r.file]);
                return {id:"picture-"+(i+1),assetId:"picture-"+(i+1),label:r.name,role:r.role,mediaType:"image",mimeType,
                    storageKey:archived.storageKey,tags:[],enabled:true,usage:"reference",mediaBinding:"fixed_archive"};
            });
            const model=this.model(initial,t);
            const segment:Record<string,unknown>={id:segmentId,prompt:clip.compiledPrompt,duration:clip.seconds,taskMode:referenceBindings.length?"ref2va":"t2va",
                referenceBindings,selectedVideoModel:model,selectedVideoModelEnabled:true,h3ParameterOverrides:["selectedVideoModel","selectedVideoModelEnabled"],
                tailFrameContinuation:false,motionContextEnabled:false,videoContinuation:false,storyboardCompositeEnabled:false};
            const previous=initial.episodes[t.episodeId].selections[t.clipId];
            if(previous){
                const previousFile=resolveFolderPath(initial.root,previous.file),previousSha=initial.inputHashes[previous.file];
                const probe=await probeMedia(previousFile);
                if(probe?.durationMs&&probe.width&&probe.height&&hashFolderFile(initial.root,previous.file)===previousSha){
                    const video=media.store(fs.readFileSync(previousFile),{name:path.basename(previous.file),mimeType:previous.file.endsWith(".webm")?"video/webm":"video/mp4",category:"input"});
                    if(video.sha256!==previousSha)throw new FolderEditConflict([previous.file]);
                    segment.resultStorageKey=video.storageKey;segment.result=video.storageKey;
                    segment.results=[{storageKey:video.storageKey,type:"video",url:video.storageKey}];
                }
            }
            if(this.basis(this.project(session),t)!==seedHash)throw new FolderEditConflict(["Clip input"]);
            const concurrent=load();
            if(concurrent&&projects.get(concurrent.workspaceId)){
                this.nodes(concurrent);this.opened.set(concurrent.workspaceId,session.token);return describe(concurrent,this.project(session));
            }
            const metadata=createH3NodeMetadata({}, {segments:[segment]});
            const created=projects.create({id:workspaceId,title:"片段实验画布 · "+t.clipId,nodes:[{id:nodeId,type:"minimax-h3:video",title:"H3导演台",
                position:{x:0,y:0},width:1960,height:1080,metadata}],connections:[]});
            if(!created.created)throw Error("无法创建实验画布");
            w={...t,workspaceId,nodeId,segmentId,seedHash};settings.set(id,w);this.opened.set(workspaceId,session.token);
            return describe(w,initial);
        }
        const s=scope.passthrough().parse(input),w=load();
        if(!w||s.workspaceId!==w.workspaceId||this.opened.get(w.workspaceId)!==session.token)throw Error("实验画布与当前片段或会话不匹配");
        if(action==="candidates")return {...describe(w,initial),candidates:this.candidates(w)};
        const change=adopt.parse(input),opKey=id+":"+change.operationId,fingerprint=folderExecutionHash(change);
        const prior=settings.get(opKey) as {fingerprint:string;takeId:string;committed?:boolean}|undefined;
        if(prior&&prior.fingerprint!==fingerprint)throw new FolderEditConflict([change.operationId]);
        const old=readFolderHistory(initial,t.episodeId,t.clipId).takes.find(x=>x.id===change.operationId);
        if(prior&&old&&(prior.committed||folderSelectionCommitted(initial.root,t.episodeId,t.clipId,{file:old.file,sha256:old.sha256,takeId:old.id},{selectionVersion:change.expectedSelectionVersion},initial.project.id))){
            settings.set(opKey,{fingerprint,takeId:old.id,committed:true});return {take:old,mediaSubmitted:false};
        }
        if(this.basis(initial,t)!==change.expectedInputHash)throw new FolderEditConflict(["Clip input"]);
        const selected=initial.episodes[t.episodeId].selections[t.clipId];
        if(prior&&old&&selected?.takeId===old.id&&selected.sha256===old.sha256){
            settings.set(opKey,{fingerprint,takeId:old.id,committed:true});return {take:old,mediaSubmitted:false};
        }
        if(folderSelectionVersion(initial,t.episodeId,t.clipId)!==change.expectedSelectionVersion)throw new FolderEditConflict(["Clip selection"]);
        const candidate=this.candidates(w).find(c=>c.id===change.candidateId);
        if(!candidate)throw Error("候选视频缺少匹配的原任务或归档证据");
        const archive=media.meta(candidate.storageKey);
        if(!archive||selectedVideoArchiveDigest(archive)!==candidate.sha256)throw Error("候选视频归档已变化");
        const probe=await probeMedia(archive.filePath);
        if(!probe?.durationMs||!probe.width||!probe.height)throw Error("候选视频不能完成实际媒体核验");
        const current=this.project(session);
        if(this.basis(current,t)!==change.expectedInputHash||folderSelectionVersion(current,t.episodeId,t.clipId)!==change.expectedSelectionVersion)throw new FolderEditConflict(["Clip input or selection"]);
        if(!this.candidates(w).some(c=>c.id===candidate.id))throw Error("候选视频归属已变化");
        const file=importFolderVideo(current.root,archive.filePath,candidate.sha256,archive.mimeType==="video/webm"?"webm":"mp4");
        // Record real refinement provenance separately from native folder attempts.
        // A video-only adoption does not claim its modified experimental prompt is the formal input.
        const take:FolderTake={version:1,kind:"take",id:change.operationId,projectId:current.project.id,...t,createdAt:candidate.createdAt,file,
            sha256:candidate.sha256,source:"local",refinement:{workspaceId:w.workspaceId,nodeId:candidate.nodeId,segmentId:candidate.segmentId,
                taskId:candidate.taskId,logId:candidate.logId,storageKey:candidate.storageKey,durationMs:probe.durationMs,model:candidate.model,
                prompt:candidate.prompt,seedHash:w.seedHash}};
        if(old&&folderExecutionHash(old)!==folderExecutionHash(take))throw new FolderEditConflict([change.operationId]);
        settings.set(opKey,{fingerprint,takeId:take.id});
        appendFolderHistory(current,take);
        selectFolderVideo(current.root,t.episodeId,t.clipId,{file,sha256:take.sha256,takeId:take.id},{selectionVersion:change.expectedSelectionVersion},current.project.id,
            p=>preserveFolderSelection(p,t.episodeId,t.clipId),p=>{if(this.basis(p,t)!==change.expectedInputHash)throw new FolderEditConflict(["Clip input"]);});
        settings.set(opKey,{fingerprint,takeId:take.id,committed:true});
        return {take,mediaSubmitted:false};
    }
}

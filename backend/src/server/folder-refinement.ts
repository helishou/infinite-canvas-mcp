import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import sharp from "sharp";
import {z} from "zod";
import {folderAssetRelativePath,readFolderProject,resolveFolderPath} from "@basketikun/canvas-agent/drama/folder-project";
import {adoptFolderAssetImage,pendingFolderAssetImage,FolderEditConflict,readFolderAssetImageReceipt} from "@basketikun/canvas-agent/drama/folder-transactions";
import type {Stores} from "../stores/index.js";

const key=z.string().min(1), digest=z.string().regex(/^[a-f0-9]{64}$/);
const target=z.object({assetId:key,lookId:key}).strict();
const scope=target.extend({workspaceId:key});
const restore=scope.extend({operationId:z.string().uuid(),expectedSha256:digest});
const adopt=restore.extend({nodeId:key,storageKey:key,sha256:digest});
type Target=z.infer<typeof target>;
type Session={root:string;projectId:string;token:string};
type Workspace={workspaceId:string;file:string;sha256:string;storageKey:string;last?:string};
type Operation={fingerprint:string;expectedFile:string;restoreFile?:string;nodeId:string;sha256:string;storageKey?:string};
const hash=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");

async function inspect(bytes:Buffer,expected:string){
    if(hash(bytes)!==expected)throw Error("图片内容与归档摘要不一致");
    const image=sharp(bytes,{failOn:"warning"});
    const {format,width,height}=await image.metadata();
    if(format!=="jpeg"&&format!=="png"&&format!=="webp")throw Error("仅支持 PNG、JPEG、WebP 图片");
    await image.stats(); // Force a full decode before accepting any file.
    return {mimeType:"image/"+format,extension:format==="jpeg"?"jpg":format,width,height};
}

function current(session:Session,{assetId,lookId}:Target){
    const p=readFolderProject(session.root),asset=p.assets[assetId];
    if(p.project.id!==session.projectId||asset?.kind!=="character"||!Object.hasOwn(asset.looks,lookId))
        throw Error("角色或造型与当前工程不匹配");
    const look=asset.looks[lookId],picture=look.portrait??look.main??look.fullbody;
    if(!picture)throw Error("该角色造型尚无图片");
    const file=folderAssetRelativePath(asset)+"/"+picture;
    return {file,sha256:p.inputHashes[file],name:asset.name};
}

type Node={id:string;type:string;title?:string;metadata?:Record<string,any>};
type Candidate={nodeId:string;storageKey:string;title:string;sha256:string;mimeType:string};

// Only the server owns this mapping. Neither canvas metadata nor a client supplied
// project id grants access to a folder. No episode or production is created.
export class FolderRefinement {
    private opened=new Map<string,string>();
    constructor(private stores:Stores){}

    // A new Backend process has no live session. Finish only an exact journal
    // already authorized before the crash, never create a new edit on open.
    recover(root:string){
        const {settings}=this.stores;
        const marker="refinement-pending:"+hash(root);
        const pending=settings.get(marker) as {operationId:string;extension:string}|null;
        if(!pending)return;
        const {operationId,extension}=pending;
        const record=pendingFolderAssetImage(root,operationId)??readFolderAssetImageReceipt(root,operationId);
        if(!record)return;
        const {projectId,assetId,lookId,workspaceId,nodeId,sha256,previousSha256,previousFile,file}=record;
        const id="refinement:"+hash(JSON.stringify([root,projectId,assetId,lookId]));
        const op=settings.get(id+":"+operationId) as Operation|undefined;
        const w=settings.get(id) as Workspace|undefined;
        if(!op?.storageKey||w?.workspaceId!==workspaceId||op.nodeId!==nodeId||op.sha256!==sha256||
            w.file!==previousFile||w.sha256!==previousSha256||op.expectedFile!==previousFile)return;
        const bytes=fs.readFileSync(resolveFolderPath(root,file));
        adoptFolderAssetImage(root,{operationId,extension,projectId,assetId,lookId,workspaceId,nodeId,sha256,
            bytes,expectedFile:previousFile,expectedSha256:previousSha256,restoreFile:op.restoreFile});
        settings.set(id,{...w,file,sha256,last:operationId,storageKey:op.storageKey});
        settings.delete(marker);
    }

    private nodes(id:string):Node[]{
        const project=this.stores.projects.get(id);
        if(!project||project.episodeId||!Array.isArray(project.nodes))throw Error("实验画布不存在或已绑定分集");
        return project.nodes;
    }

    private candidates(workspaceId:string):Candidate[]{
        const nodes=this.nodes(workspaceId),results:Candidate[]=[];
        for(const node of nodes){
            const m=node.metadata;
            if(!m||!(node.type==="image"||node.type==="config"&&m.smart===true))continue;
            const slots=Array.isArray(m.images)&&m.images.length?m.images:[m];
            for(const slot of slots){
                const storageKey=slot?.storageKey;
                if(typeof storageKey!=="string"||!storageKey||slot.status&&slot.status!=="success")continue;
                const media=this.stores.media.meta(storageKey);
                if(!media?.sha256||!media.mimeType.startsWith("image/"))continue;
                const parent=m.source==="Backend canvas image dispatcher"?
                    nodes.find(n=>Array.isArray(n.metadata?.generatedResultIds)&&n.metadata.generatedResultIds.includes(node.id)):undefined;
                const taskId=slot.generationTaskId??parent?.metadata?.generationTaskId;
                if(taskId||m.source==="Backend canvas image dispatcher"||node.type==="config"){
                    if(typeof taskId!=="string")continue;
                    const task=this.stores.tasks.get(taskId),nodeId=parent?.id??node.id;
                    if(task?.kind!=="canvas-image"||task.status!=="succeeded"||
                        (task.projectId??task.input.projectId)!==workspaceId||(task.nodeId??task.input.nodeId)!==nodeId||
                        !Array.isArray(task.result?.media)||!task.result.media.some(item=>item?.storageKey===storageKey)||
                        !this.stores.logs.list({projectId:workspaceId,nodeId,runtimeTaskId:taskId,status:"success"})
                            .some(log=>log.outputs.some(output=>output.storageKey===storageKey)))continue;
                }
                results.push({nodeId:node.id,storageKey,title:node.title||"图片",sha256:media.sha256,mimeType:media.mimeType});
            }
        }
        return results;
    }

    async run(session:Session,action:"open"|"candidates"|"adopt"|"restore",body:unknown){
        const {root,projectId}=session;
        const input=action==="open"?{action:"open" as const,...target.parse(body)}:
            action==="candidates"?{action:"candidates" as const,...scope.parse(body)}:
            action==="adopt"?{action:"adopt" as const,...adopt.parse(body)}:{action:"restore" as const,...restore.parse(body)};
        const {assetId,lookId}=input;
        const id="refinement:"+hash(JSON.stringify([root,projectId,assetId,lookId]));
        const {settings,media,projects}=this.stores;
        const load=()=>settings.get(id) as Workspace|undefined;
        const read=(file:string)=>fs.readFileSync(resolveFolderPath(root,file));
        const describe=(w:Workspace)=>{
            const source=media.meta(w.storageKey);
            if(!source||source.sha256!==w.sha256)throw Error("实验画布源图已变更，请重新打开");
            const prior=w.last?readFolderAssetImageReceipt(root,w.last):null;
            return {workspaceId:w.workspaceId,assetId,lookId,currentSha256:w.sha256,
                source:{storageKey:w.storageKey,sha256:w.sha256,mimeType:source.mimeType,width:source.width,height:source.height,bytes:source.bytes},
                canRestore:!!prior&&prior.workspaceId===w.workspaceId&&prior.file===w.file&&prior.sha256===w.sha256};
        };
        if(input.action==="open"){
            const {file,sha256,name}=current(session,input);
            const bytes=read(file),info=await inspect(bytes,sha256);
            const live=current(session,input);
            if(file!==live.file||sha256!==live.sha256)throw new FolderEditConflict([file]);
            let w=load();
            if(!w||!projects.get(w.workspaceId)){
                const workspaceId=randomUUID();
                if(!projects.create({id:workspaceId,title:"实验画布 · "+name+" / "+lookId,nodes:[],connections:[]}).created)
                    throw Error("无法创建实验画布");
                w={workspaceId,file,sha256,storageKey:""};
            }
            this.nodes(w.workspaceId);
            if(w.file!==file||w.sha256!==sha256||media.meta(w.storageKey)?.sha256!==sha256){
                const source=media.store(bytes,{...info,name:path.basename(file),category:"input"});
                w={...w,file,sha256,storageKey:source.storageKey};
                settings.set(id,w);
            }
            this.opened.set(w.workspaceId,session.token);
            return describe(w);
        }
        const w=load();
        const {workspaceId}=input;
        if(w?.workspaceId!==workspaceId||this.opened.get(workspaceId)!==session.token)
            throw Error("实验画布与当前会话、角色或造型不匹配");
        this.nodes(workspaceId);
        if(input.action==="candidates"){
            current(session,input);
            return {candidates:this.candidates(workspaceId).filter(item=>item.sha256!==w.sha256)};
        }
        const {operationId,expectedSha256}=input;
        const opKey=id+":"+operationId,fingerprint=hash(JSON.stringify(input));
        let op=settings.get(opKey) as Operation|undefined;
        if(op&&op.fingerprint!==fingerprint)throw new FolderEditConflict([operationId]);
        const saved=readFolderAssetImageReceipt(root,operationId);
        if(saved){
            if(!op||saved.workspaceId!==workspaceId||saved.nodeId!==op.nodeId||saved.sha256!==op.sha256||
                saved.projectId!==projectId||saved.assetId!==assetId||saved.lookId!==lookId)
                throw new FolderEditConflict([operationId]);
            if(w.sha256===saved.previousSha256&&current(session,input).sha256===saved.sha256){
                const next={...w,file:saved.file,sha256:saved.sha256,last:operationId,storageKey:op.storageKey!};
                settings.set(id,next);
                return {...describe(next),receipt:saved};
            }
            return {...describe(w),receipt:saved};
        }
        if(w.sha256!==expectedSha256)throw new FolderEditConflict([w.file]);
        if(!op){
            if(input.action==="adopt"){
                op={fingerprint,expectedFile:w.file,nodeId:input.nodeId,storageKey:input.storageKey,sha256:input.sha256};
            }else{
                const prior=w.last?readFolderAssetImageReceipt(root,w.last):null;
                if(!prior||prior.workspaceId!==workspaceId||prior.projectId!==projectId||prior.assetId!==assetId||
                    prior.lookId!==lookId||prior.file!==w.file||prior.sha256!==expectedSha256)
                    throw Error("未找到匹配的上一版本");
                op={fingerprint,expectedFile:w.file,nodeId:prior.nodeId,restoreFile:prior.previousFile,sha256:prior.previousSha256};
            }
        }
        const verify=()=>{
            const live=load();
            if(live?.workspaceId!==workspaceId||this.opened.get(workspaceId)!==session.token||
                live.file!==w.file||live.sha256!==expectedSha256)throw new FolderEditConflict([w.file]);
            if(input.action==="restore")this.nodes(workspaceId);
            if(input.action!=="adopt")return;
            if(input.sha256===expectedSha256||!this.candidates(workspaceId).some(c=>
                c.nodeId===input.nodeId&&c.storageKey===input.storageKey&&c.sha256===input.sha256))
                throw Error("候选图片与当前画布节点不匹配");
        };
        verify();
        const bytes=op.restoreFile?read(op.restoreFile):await media.read(op.storageKey!);
        const info=await inspect(bytes,op.sha256);
        verify();
        if(!op.storageKey)op.storageKey=media.store(bytes,{...info,name:path.basename(op.restoreFile!),category:"input"}).storageKey;
        const competing=settings.get(opKey) as Operation|undefined;
        if(competing&&competing.fingerprint!==fingerprint)throw new FolderEditConflict([operationId]);
        // Persist the exact preimage before the folder journal so retries after a crash
        // can resume even while normal folder reads are blocked by recovery.
        settings.set(opKey,op);
        const marker="refinement-pending:"+hash(root);
        const prior=settings.get(marker) as {operationId:string}|undefined;
        if(prior&&prior.operationId!==operationId&&pendingFolderAssetImage(root,prior.operationId))
            throw new FolderEditConflict([prior.operationId]);
        settings.set(marker,{operationId,extension:info.extension});
        const receipt=adoptFolderAssetImage(root,{projectId,assetId,lookId,workspaceId,expectedSha256,operationId,
            expectedFile:op.expectedFile,restoreFile:op.restoreFile,nodeId:op.nodeId,sha256:op.sha256,bytes,extension:info.extension});
        const next={...w,file:receipt.file,sha256:receipt.sha256,last:operationId,storageKey:op.storageKey};
        settings.set(id,next);
        settings.delete(marker);
        return {...describe(next),receipt};
    }
}

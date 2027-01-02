import {resolveDirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import {auditFolderRhythm} from "@basketikun/canvas-agent/drama/folder-rhythm-audit";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { Stores } from "../stores/types.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import type { RuntimeTask } from "../db.js";
import {h3Defaults,H3_DEFAULT_SELECTED_VIDEO_MODEL} from "../canvas/h3-run-input.js";
import { holdEngineBatchQueue } from "../canvas/engine-batch-lease.js";
import { registerFolderBatch,folderBatchKey,reportFolderCapture,type FolderBatchEntry,type FolderBatchTarget } from "./folder-batch-journal.js";
import { resolveChannelLimit } from "../canvas/channel-concurrency.js";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import { resolveVideoEngineTarget, normalizeWorkflowEngineUrl } from "../canvas/workflow-revision-pin.js";
import { configuredModelCatalog, resolveConfiguredModelIdentity, resolveModelScript } from "../canvas/model-workflow.js";
import { checkVideoPromptLength, videoCapabilitiesOf } from "../canvas/model-video-capability.js";
import { archivedVideoReceipt, videoSubmissionNeedsReconciliation } from "../canvas/video-submission-recovery.js";
import { readFolderProject, resolveFolderPath, hashFolderFile, folderSavedVideoModel,folderSavedVideoSize,folderClipArchived, folderIdSchema, type FolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { appendFolderHistory, folderClipInput, folderExecutionHash, folderExecutionInputSchema, importFolderVideo, preserveFolderSelection, readFolderHistory, type FolderAttempt, type FolderTake, type FolderExecutionInput } from "@basketikun/canvas-agent/drama/folder-execution";
import {extractLastVideoFrame,inspectTailFrame} from "../engine-contract/tail-frame.js";
import {assertFolderContinuityExecutable} from "@basketikun/canvas-agent/drama/folder-continuity";
import { selectFolderVideo, folderSelectionVersion, folderSelectionCommitted, withFolderLock, pendingFolderJournals, FolderEditConflict } from "@basketikun/canvas-agent/drama/folder-transactions";

const identity=folderIdSchema;
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const choice=z.object({episodeId:identity,clipId:identity,model:z.string().min(1),useSavedModel:z.literal(true).optional(),size:z.string().regex(/^[1-9]\d*x[1-9]\d*$/).optional()}).strict();
export const folderPreviewInput=choice.extend({model:choice.shape.model.optional()});
const autoSelection=z.object({selectionVersion:sha}).strict();
export const folderRunInput=choice.extend({attemptId:z.string().uuid(),expectedHash:sha,selectIfUnchanged:autoSelection.optional()}).strict();
// A batch is a set of individually reviewed, immutable execution requests.
const batchChoice=z.object({episodeId:identity,clipIds:z.array(identity).min(1).max(64),model:choice.shape.model.optional(),size:choice.shape.size,selectIfUnchanged:z.literal(true).optional()}).strict().refine(v=>new Set(v.clipIds).size===v.clipIds.length,"Duplicate Clip in batch");
export const folderBatchPreviewInput=batchChoice;
const batchBody=z.object({version:z.literal(1),projectId:identity,scope:sha,requests:z.array(folderRunInput).min(1).max(64)}).strict();
export const folderBatchRunInput=batchBody.extend({planId:sha}).strict().superRefine((v,ctx)=>{
    if(new Set(v.requests.map(r=>r.episodeId+"/"+r.clipId)).size!==v.requests.length||new Set(v.requests.map(r=>r.attemptId)).size!==v.requests.length||new Set(v.requests.map(r=>r.episodeId)).size!==1)
        ctx.addIssue({code:"custom",message:"Batch must have distinct Clip and attempt identities in one episode"});
});
export const folderTargetInput=z.object({episodeId:identity,clipId:identity}).strict();
export const folderAttemptInput=folderTargetInput.extend({attemptId:z.string().uuid()}).strict();
export const folderAdoptInput=folderTargetInput.extend({takeId:z.string().uuid(),selectionHash:sha.optional(),selectionVersion:sha.optional()}).strict().refine(v=>!!v.selectionHash||!!v.selectionVersion,"A selection basis is required");
const imageMime:Record<string,string>={".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp"};

const taskIdOf=(scope:string,id:string)=>"folder-video-"+folderExecutionHash([scope,id]);
const record=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
function fresh(p:FolderProject){const next=readFolderProject(p.root,{includeSourceFiles:true});if(next.project.id!==p.project.id)throw Error("Project identity changed; reopen");return next;}

export class FolderExecutionService {
    private readonly instanceId:string;
    private journalCursor="";
    private journalFlight?:Promise<void>;
    private readonly hashCache=new Map<string,{stat:string;value:string}>();
    private historyDigest(project:FolderProject,file:string){
        const key=project.root+"/"+file,st=fs.statSync(resolveFolderPath(project.root,file));
        const signature=[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(":");
        const cached=this.hashCache.get(key);
        if(cached?.stat===signature)return cached.value;
        const value=hashFolderFile(project.root,file),after=fs.statSync(resolveFolderPath(project.root,file));
        if(signature!==[after.dev,after.ino,after.size,after.mtimeMs,after.ctimeMs].join(":"))throw Error("Take media changed while reading");
        this.hashCache.set(key,{stat:signature,value});return value;
    }
    constructor(private readonly stores:Stores,private readonly generation:Pick<CanvasGenerationService,"start">,
        private readonly reclaimTask?:(task:RuntimeTask)=>Promise<RuntimeTask>|RuntimeTask){
        const key="folder.execution.instanceId",found=stores.settings.get(key);
        this.instanceId=typeof found==="string"&&found?found:randomUUID();
        if(found!==this.instanceId)stores.settings.set(key,this.instanceId);
    }
    scope(p:Pick<FolderProject,"root"|"project">){return this.scopeOf(p);}
    private scopeOf(p:Pick<FolderProject,"root"|"project">){return folderExecutionHash([this.instanceId,p.root,p.project.id]);}
    /** No story compilation, archive hashing or engine calls: read the local
     * durable admission/capture records and actual task status. Full evidence
     * is read only when a user opens one Clip's execution history. */
    queue(project:Pick<FolderProject,"root"|"project">){
        const scope=this.scopeOf(project);
        return this.stores.tasks.listFolderCaptureIntents(scope).filter(row=>row.root===project.root&&row.projectId===project.project.id).map(row=>{
            const exact=row.taskId===taskIdOf(scope,row.attemptId)&&row.admissionScope===scope&&row.admissionAttemptId===row.attemptId&&row.admissionInputHash===row.inputHash&&(!row.taskStatus||row.taskKind==="canvas-video");
            let state="reconciling",reason=row.reason;
            if(!exact)reason="Original task identity is not verified";
            else if(row.taskStatus){
                reason=row.error??row.reason;
                if(row.taskStatus==="queued"||row.taskStatus==="running")state=row.taskStatus;
                else if(row.taskStatus==="awaiting_confirmation")state="reconciling";
                else if(row.taskStatus==="succeeded")state=["captured","selected","selection-skipped"].includes(row.state)?(row.state==="selection-skipped"?"selection-skipped":"completed"):row.state==="blocked"?"reconciling":"capturing";
                else {
                    // Terminal observations may still have an unknown upstream
                    // receipt. Read exact task/events only for these exceptions.
                    const task=this.stores.tasks.get(row.taskId);
                    if(task&&!(videoSubmissionNeedsReconciliation(task,this.stores.tasks.events(task.id))||archivedVideoReceipt(task)))state=row.taskStatus;
                }
            }else if(row.admissionState==="closed"&&!row.prunedStatus)state="cancelled";
            else if(row.prunedStatus==="succeeded"&&["captured","selected","selection-skipped"].includes(row.state))state=row.state==="selection-skipped"?"selection-skipped":"completed";
            else if(!row.prunedStatus&&row.admissionState==="reserved"){state="registered";reason="Original attempt registered; resume or close the same receipt";}
            else reason="Original admitted task is unavailable; reconcile the receipt";
            return {episodeId:row.episodeId,clipId:row.clipId,attemptId:row.attemptId,taskId:row.taskId,state,reason,model:exact?row.model:undefined,progress:exact?row.progress:0,updatedAt:exact?row.updatedAt:undefined,createdAt:exact?row.createdAt:undefined};
        });
    }

    models(){
        const config=this.stores.settings.get("ai.config");
        return configuredModelCatalog(config,{capability:"video"}).filter(m=>resolveVideoEngineTarget(config,m.id)&&!resolveModelScript(config,m.id));
    }
    defaultModel(){
        const defaults=h3Defaults(this.stores.settings);
        return typeof defaults.selectedVideoModel==="string"&&defaults.selectedVideoModelEnabled!==false
            ? defaults.selectedVideoModel : H3_DEFAULT_SELECTED_VIDEO_MODEL;
    }
    savedModel(project:FolderProject,episodeId:string,clipId:string){
        return folderSavedVideoModel(project,episodeId,clipId)??this.defaultModel();
    }
    private resolveChoice(project:FolderProject,request:z.infer<typeof folderPreviewInput>):z.infer<typeof choice>{
        const size=request.size??folderSavedVideoSize(project,request.episodeId,request.clipId);
        if(request.model&&!request.useSavedModel)return {...request,model:request.model,size};
        const model=this.savedModel(project,request.episodeId,request.clipId);
        if(request.model&&request.model!==model)throw new FolderEditConflict(["Saved Clip model changed"]);
        return {...request,model,size,useSavedModel:true};
    }
    private target(model:string){
        const config=this.stores.settings.get("ai.config"),identity=resolveConfiguredModelIdentity(config,model);
        if(identity.status!=="resolved"||identity.id!==model||identity.model.capability!=="video"||resolveModelScript(config,model))throw Error("Choose a configured video model with a fixed engine workflow");
        const target=resolveVideoEngineTarget(config,model);
        if(!target)throw Error("Model has no verified execution engine");
        return {config,target,routeHash:folderExecutionHash([target.channelId,normalizeWorkflowEngineUrl(target.baseUrl),target.model])};
    }
    /** Exact selected predecessor, backed by original capture evidence.
     * Never infer continuity from filename or an unverified local import. */
    private tailSource(p:FolderProject,episodeId:string,clipId:string,seen=new Set<string>()){
        const incoming=p.episodes[episodeId]?.boundaries?.filter(b=>b.to===clipId),boundary=incoming?.length===1?incoming[0]:undefined;
        if(incoming?.length&&incoming.length!==1&&incoming.some(b=>b.tailFrame))throw Error("FOLDER_CONTINUITY_REVIEW_REQUIRED: ambiguous predecessor");
        if(!boundary?.tailFrame)return undefined;
        if(seen.has(clipId)||boundary.motionContext||boundary.videoContinuation)throw Error("FOLDER_CONTINUITY_REVIEW_REQUIRED: unsupported continuation");
        seen.add(clipId);
        const selection=p.episodes[episodeId].selections[boundary.from];
        if(!selection?.takeId)throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: select a verified predecessor take");
        const history=readFolderHistory(p,episodeId,boundary.from),take=history.takes.find(t=>t.id===selection.takeId);
        const attempt=take&&history.attempts.find(a=>a.id===take.attemptId);
        if(!take||take.source!=="execution"||!attempt||take.file!==selection.file||take.sha256!==p.inputHashes[selection.file]||selection.sha256!==take.sha256)throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: original selected take is not exact");
        const task=this.ownedTask(p,attempt);
        if(!task)throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: original execution receipt unavailable");
        const evidence=this.executionEvidence(attempt,task);
        if(take.sha256!==evidence.media.sha256||take.engineTaskId!==evidence.engineTaskId||take.requestId!==evidence.requestId||folderExecutionHash(take.actualReferences)!==folderExecutionHash(evidence.actualReferences)||take.inputHash!==attempt.inputHash)throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: original capture evidence differs");
        if(folderExecutionHash(folderClipInput(p,episodeId,boundary.from))!==folderExecutionHash(attempt.input.clip))throw Error("FOLDER_TAIL_SOURCE_OUTDATED: predecessor creative input changed");
        this.assertTailBasis(p,attempt.input,seen);
        return {fromClipId:boundary.from,sourceTakeId:take.id,sourceFile:take.file,sourceSha256:take.sha256,sourceSelectionVersion:folderSelectionVersion(p,episodeId,boundary.from),sourceInputHash:attempt.inputHash};
    }
    private assertTailBasis(p:FolderProject,input:FolderExecutionInput,seen=new Set<string>()){
        const {episodeId,clipId}=input.clip;
        const actual=this.tailSource(p,episodeId,clipId,seen);
        if(!actual&&!input.tailFrame)return;
        if(!actual||!input.tailFrame||Object.entries(actual).some(([key,value])=>input.tailFrame![key as keyof NonNullable<FolderExecutionInput["tailFrame"]>]!==value))throw new FolderEditConflict(["Predecessor selected take changed"]);
    }
    private tailBasisCurrent(p:FolderProject,input:FolderExecutionInput){try{this.assertTailBasis(p,input);return true;}catch{return false;}}
    private async prepareTail(p:FolderProject,episodeId:string,clipId:string){
        const source=this.tailSource(p,episodeId,clipId);
        if(!source)return undefined;
        const absolute=resolveFolderPath(p.root,source.sourceFile);
        if(hashFolderFile(p.root,source.sourceFile)!==source.sourceSha256)throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: predecessor bytes changed");
        const png=await extractLastVideoFrame(absolute);
        if(hashFolderFile(p.root,source.sourceFile)!==source.sourceSha256||await inspectTailFrame(png)!=="visible")throw Error("FOLDER_TAIL_SOURCE_UNVERIFIED: predecessor changed or black tail frame");
        return {proof:{...source,artifactSha256:digest(png),captureMethod:"last-decoded-v1" as const,slot:"first_frame" as const},png};
    }
    private readonly rhythmReports=new WeakMap<FolderProject,Map<string,ReturnType<typeof auditFolderRhythm>>>();
    async previewFrozen(project:FolderProject,request:z.infer<typeof choice>){return this.previewInput(project,this.resolveChoice(project,request),false);}
    async preview(project:FolderProject,request:z.infer<typeof folderPreviewInput>){return this.previewInput(project,this.resolveChoice(project,request),true);}
    private async previewInput(project:FolderProject,request:z.infer<typeof choice>,resolveTail:boolean){
        if(project.episodes[request.episodeId]?.archivedAt)throw Error("分集已归档，只读；请先取消归档："+request.episodeId);
        if(folderClipArchived(project,request.episodeId,request.clipId))throw Error("段已归档，只读；请先取消归档："+request.clipId);
        assertFolderContinuityExecutable(project,request.episodeId,request.clipId,{allowTailFrame:true});
        // A freshly loaded project object is immutable for this preview pass;
        // one episode audit is shared across all target previews in the batch.
        let reports=this.rhythmReports.get(project);
        if(!reports){reports=new Map();this.rhythmReports.set(project,reports);}
        let audit=reports.get(request.episodeId);
        if(!audit){const effective=resolveDirectingRules(project.project.directingRules,project.episodes[request.episodeId]?.directingRules);
            audit=auditFolderRhythm(project,request.episodeId,{settings:effective.settings});reports.set(request.episodeId,audit);}
        const targetFindings=audit.findings.filter(f=>f.clipId===request.clipId);
        const errors=targetFindings.filter(f=>f.severity==="error");
        if(errors.length)throw Error("DIRECTING_RULES_BLOCKED: "+errors.map(f=>f.code+": "+f.message).join("; "));

        const clip=folderClipInput(project,request.episodeId,request.clipId),{config,target,routeHash}=this.target(request.model);
        if(clip.references.some(r=>!imageMime[path.extname(r.file).toLowerCase()]))throw Error("Folder reference must be PNG, JPEG or WebP");
        const check=checkVideoPromptLength(config,request.model,clip.compiledPrompt);
        if(!check.ok)throw Error("Prompt exceeds the configured model limit");
        const cap=videoCapabilitiesOf(config,request.model);
        if(cap.maxVideoSeconds&&clip.seconds>cap.maxVideoSeconds)throw Error("Clip exceeds configured model duration");
        const info=await new CanvasEngineClient(target.baseUrl,target.token).modelInfo(target.model,{referenceCount:clip.references.length+(clip.incomingBoundary?.tailFrame?1:0),executionOnly:true});
        if(!info.executionOnlyAllowed||info.dynamicRouting||!info.workflowRevision||info.capability&&info.capability!=="video")throw Error("Engine did not attest a fixed video workflow revision");
        if(info.driver!=="tela"&&clip.references.length>info.mediaInputs.images.length)throw Error("Workflow cannot accept all ordered reference images");
        if(info.imageInput.counts.length&&!info.imageInput.counts.includes(clip.references.length+(clip.incomingBoundary?.tailFrame?1:0)))throw Error("Workflow does not support this number of references");
        const wantsTail=clip.incomingBoundary?.tailFrame===true;
        // Only native Tela has an independently transported first_frame.
        // Do not append an ordinary image to ComfyUI or a dynamic route.
        if(wantsTail&&info.driver!=="tela")throw Error("FOLDER_CONTINUITY_REVIEW_REQUIRED: fixed workflow has no verified dedicated first_frame transport");
        const tail=wantsTail&&resolveTail?await this.prepareTail(project,request.episodeId,request.clipId):undefined;
        const input=folderExecutionInputSchema.parse({clip,model:request.model,size:request.size,workflowRevision:info.workflowRevision,engineModel:target.model,channelId:target.channelId,routeHash,...(tail?{tailFrame:tail.proof}:{})});
        if(tail)this.assertTailBasis(fresh(project),input);
        const localQueue=info.fixedLocalPromptQueue&&info.runTarget==="local"&&/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/v1)?\/?$/.test(target.baseUrl)
            ?{id:info.fixedLocalPromptQueue,routeHash,channelId:target.channelId}:undefined;
        return {input,inputHash:folderExecutionHash(input),...(localQueue?{localQueue}:{}),selectionVersion:folderSelectionVersion(project,request.episodeId,request.clipId),ruleAudit:targetFindings};
    }
    verifySelectedForProduction(project:FolderProject,request:z.infer<typeof choice>,pin:{workflowRevision:string;routeHash:string}){
        const selection=project.episodes[request.episodeId]?.selections[request.clipId];
        if(!selection?.takeId)throw Error("Current selected take is not verified");
        const history=readFolderHistory(project,request.episodeId,request.clipId);
        const take=history.takes.find(t=>t.id===selection.takeId),attempt=take&&history.attempts.find(a=>a.id===take.attemptId);
        if(!take||take.source!=="execution"||!attempt||take.file!==selection.file||take.sha256!==project.inputHashes[selection.file]||
            folderExecutionHash(folderClipInput(project,request.episodeId,request.clipId))!==folderExecutionHash(attempt.input.clip)||
            attempt.input.model!==request.model||attempt.input.size!==request.size||attempt.input.workflowRevision!==pin.workflowRevision||attempt.input.routeHash!==pin.routeHash)throw Error("Selected take does not match reviewed creative input/workflow");
        this.assertTailBasis(project,attempt.input);
        const task=this.ownedTask(project,attempt);if(!task)throw Error("Original selected task is not verified");
        const evidence=this.executionEvidence(attempt,task);
        if(take.sha256!==evidence.media.sha256||take.requestId!==evidence.requestId||take.engineTaskId!==evidence.engineTaskId||
            folderExecutionHash(take.actualReferences)!==folderExecutionHash(evidence.actualReferences))throw Error("Selected take differs from original execution evidence");
        return true;
    }
    async previewBatch(project:FolderProject,request:z.infer<typeof folderBatchPreviewInput>){
        const p=fresh(project),rows=[],requests:z.infer<typeof folderRunInput>[]=[];
        for(const clipId of request.clipIds){
            const target={episodeId:request.episodeId,clipId};
            try{
                const choice=this.resolveChoice(p,{...target,model:request.model,size:request.size});
                const history=this.history(p,target.episodeId,target.clipId);
                if(history.attempts.some(a=>a.pending||["queued","running","awaiting_confirmation"].includes(a.status)||a.status==="relocated"&&!history.takes.some(t=>t.attemptId===a.id)))throw Error("Original Clip task still requires reconciliation");
                const preview=await this.preview(p,choice);
                requests.push({...choice,attemptId:randomUUID(),expectedHash:preview.inputHash,...(request.selectIfUnchanged?{selectIfUnchanged:{selectionVersion:preview.selectionVersion}}:{})});
                rows.push({...target,preview});
            }catch(error){rows.push({...target,error:error instanceof Error?error.message:String(error)});}
        }
        const body={version:1 as const,projectId:p.project.id,scope:this.scopeOf(p),requests};
        return {rows,plan:requests.length?{...body,planId:folderExecutionHash(body)}:null,mediaSubmitted:false};
    }
    productionQueueCapacity(channelId:string){
        const config=this.stores.settings.get("ai.config");
        const configured=resolveChannelLimit(config,channelId),global=resolveChannelLimit(config,undefined);
        return Math.min(3,configured||3,global||3);
    }
    registerProductionBatch(project:FolderProject,planId:string,targets:FolderBatchTarget[]){
        return registerFolderBatch(this.stores,project,planId,targets);
    }
    async runBatch(project:FolderProject,plan:z.infer<typeof folderBatchRunInput>){
        const {planId,...body}=plan;
        if(body.projectId!==project.project.id||body.scope!==this.scopeOf(project)||folderExecutionHash(body)!==planId)throw Error("Batch identity or digest mismatch; preview this project again");
        // Stable per-Clip attempt IDs survive transport loss and process restart.
        // The existing run pathway revalidates inputs at admission; a stale or
        // unknown sibling cannot make the remaining independent Clips rerun.
        const bindings=await registerFolderBatch(this.stores,project,planId,body.requests.map(r=>{
            const boundary=project.episodes[r.episodeId]?.boundaries?.find(b=>b.to===r.clipId&&b.tailFrame);
            return {...r,...(boundary?{predecessor:{episodeId:r.episodeId,clipId:boundary.from,mode:"selected" as const}}:{})};
        })).catch(()=>new Map<string,FolderBatchEntry>());
        const lease=await holdEngineBatchQueue([...bindings.values()].filter(b=>b.registered));
        const rows=[];
        try{for(const r of body.requests){
            const target={episodeId:r.episodeId,clipId:r.clipId,attemptId:r.attemptId};
            try{rows.push({...target,result:await this.run(project,r,undefined,bindings.get(folderBatchKey(r.episodeId,r.clipId)),planId)});}
            catch(error){
                const message=error instanceof Error?error.message:String(error);
                rows.push({...target,error:message});
                const batch=bindings.get(folderBatchKey(r.episodeId,r.clipId));
                // A previously accepted attempt can only be reported from its own receipt.
                if(batch?.registered&&!this.stores.tasks.get(taskIdOf(body.scope,r.attemptId))&&!this.stores.tasks.folderAdmission(taskIdOf(body.scope,r.attemptId)))
                    await batch.client.reportCanvasBatch(batch.binding.id,{key:batch.binding.key,state:"blocked",error:message.slice(0,12000)}).catch(()=>false);
            }
        }
        // run() records a durable child and returns before its gateway POST.
        // Release only after all original children have been accepted/ended,
        // otherwise an unrelated request could consume the next queue slot.
        const ids=rows.flatMap(r=>"result" in r&&r.result?.attempt?.taskId?[r.result.attempt.taskId]:[]);
        const check=()=>{
            try{
                if(ids.every(id=>{const task=this.stores.tasks.get(id);return !task||["succeeded","failed","cancelled","awaiting_confirmation"].includes(task.status)||this.stores.tasks.events(id).some(e=>e.type==="engine_submitted");})){void lease.release();return;}
                const timer=setTimeout(check,500);timer.unref?.();
            }catch{void lease.release();}
        };
        check();
        return {planId,rows};
        }catch(error){await lease.release();throw error;}
    }
    private ownedTask(p:FolderProject,a:FolderAttempt){
        if(a.taskId!==taskIdOf(a.scope,a.id)||a.scope!==this.scopeOf(p))return null;
        const task=this.stores.tasks.get(a.taskId);
        if(!task)return null;
        const meta=record(task.input.folderExecution);
        if(task.kind!=="canvas-video"||task.input.executionOnly!==true||task.input.projectId||task.input.nodeId||meta.scope!==a.scope||meta.attemptId!==a.id||meta.inputHash!==a.inputHash||meta.requiredFirstFrameSha256!==a.input.tailFrame?.artifactSha256||
            task.input.prompt!==a.input.clip.compiledPrompt||task.input.model!==a.input.model||String(task.input.seconds)!==String(a.input.clip.seconds)||task.input.size!==a.input.size||
            record(task.input.workflowRevisionPin).revision!==a.input.workflowRevision||folderExecutionHash([a.input.channelId,record(task.input.workflowRevisionPin).baseUrl,record(task.input.workflowRevisionPin).engineModel])!==a.input.routeHash)throw Error("Task receipt belongs to different inputs");
        const refs=Array.isArray(task.input.references)?task.input.references.map(record):[];
        const expected=[...a.input.clip.references.map(r=>r.sha256),...(a.input.tailFrame?[a.input.tailFrame.artifactSha256]:[])];
        if(JSON.stringify(refs.map(r=>r.sha256))!==JSON.stringify(expected)||a.input.tailFrame&&refs.at(-1)?.usage!=="first_frame")throw Error("Task reference receipt mismatch");
        return task;
    }
    private admission(p:FolderProject,a:FolderAttempt){
        if(a.scope!==this.scopeOf(p)||a.taskId!==taskIdOf(a.scope,a.id))return null;
        const row=this.stores.tasks.folderAdmission(a.taskId);
        if(row&&(row.scope!==a.scope||row.attemptId!==a.id||row.inputHash!==a.inputHash))throw Error("Folder admission receipt mismatch");
        return row;
    }
    private status(p:FolderProject,a:FolderAttempt,captured=false){
        const task=this.ownedTask(p,a);
        if(!task){
            const row=this.admission(p,a),pruned=this.stores.tasks.getTombstone(a.taskId);
            const closed=row?.state==="closed"&&!pruned;
            const registered=a.scope===this.scopeOf(p)&&!pruned&&!closed&&row?.state!=="admitted";
            return {status:a.scope!==this.scopeOf(p)?"relocated":closed?"closed_unsubmitted":pruned?"pruned":row?.state==="admitted"?"admitted_missing":"registered",
                progress:0,pending:a.scope===this.scopeOf(p)&&!captured&&!closed,canReclaim:false,canCloseUnsubmitted:registered&&!captured&&row?.state==="reserved"};
        }
        const pending=videoSubmissionNeedsReconciliation(task,this.stores.tasks.events(task.id));
        return {status:task.status,progress:task.progress,error:task.error,pending,canCloseUnsubmitted:false,canReclaim:(pending||archivedVideoReceipt(task))&&!!this.reclaimTask};
    }
    history(project:FolderProject,episodeId:string,clipId:string){
        const history=readFolderHistory(project,episodeId,clipId);
        let current:string|undefined;
        try{current=folderExecutionHash(folderClipInput(project,episodeId,clipId));}catch{/* source invalid, retain history */}
        const selection=project.episodes[episodeId].selections[clipId];
        return {selectionHash:project.inputHashes["episodes/"+episodeId+"/selections.json"],selectionVersion:folderSelectionVersion(project,episodeId,clipId),
            attempts:history.attempts.map(a=>{
                const intent=this.stores.tasks.folderCaptureIntent(a.taskId);
                return {...a,...this.status(project,a,history.takes.some(t=>t.attemptId===a.id)),...(intent?.scope===this.scopeOf(project)?{capture:{state:intent.state,reason:intent.reason}}:{})};
            }),
            takes:history.takes.map(t=>{
                let available=false,verified=false;
                try{available=this.historyDigest(project,t.file)===t.sha256;}catch{/* missing/corrupt archive */}
                const attempt=history.attempts.find(a=>a.id===t.attemptId);
                // The portable file is evidence of a previous capture, not a
                // signature. Verify against the original task when available.
                if(t.source==="execution"&&attempt){
                    try{const task=this.ownedTask(project,attempt);if(task){const e=this.executionEvidence(attempt,task);verified=e.engineTaskId===t.engineTaskId&&e.requestId===t.requestId&&e.media.sha256===t.sha256&&folderExecutionHash(e.actualReferences)===folderExecutionHash(t.actualReferences);}}catch{/* retain historical media */}
                }
                const selected=Boolean(selection&&(selection.takeId===t.id||(!selection.takeId&&project.inputHashes[selection.file]===t.sha256&&t.source==="local"))&&project.inputHashes[selection.file]===t.sha256);
                return {...t,available,verified:verified&&available,selected,inputOutdated:attempt?current===undefined||current!==folderExecutionHash(attempt.input.clip)||(attempt.useSavedModel||folderSavedVideoModel(project,episodeId,clipId)!==undefined)&&this.savedModel(project,episodeId,clipId)!==attempt.input.model||!this.tailBasisCurrent(project,attempt.input):t.refinement?current===undefined||folderExecutionHash([current,this.savedModel(project,episodeId,clipId)])!==t.refinement.seedHash:t.legacy?.inputOutdated===true?true:t.legacy?.folderBasis&&current!==t.legacy.folderBasis?true:t.legacy?.inputOutdated??null};
            })};
    }
    async run(project:FolderProject,request:z.infer<typeof folderRunInput>,beforeAdmission?:()=>void,batch?:FolderBatchEntry,batchPlanId?:string,queueId?:string){
        // The exact journal entry exists before task admission. Same operation
        // id after dropped HTTP response observes the original receipt only.
        const scope=this.scopeOf(project),taskId=taskIdOf(scope,request.attemptId);
        let p=fresh(project),history=readFolderHistory(p,request.episodeId,request.clipId);
        let existing=history.attempts.find(a=>a.id===request.attemptId);
        const checkExisting=()=>{
            if(!existing)return null;
            if(existing.scope!==scope||existing.taskId!==taskId||existing.input.model!==request.model||existing.input.size!==request.size||existing.inputHash!==request.expectedHash||request.useSavedModel!==undefined&&existing.useSavedModel!==request.useSavedModel||existing.selectIfUnchanged?.selectionVersion!==request.selectIfUnchanged?.selectionVersion)throw Error("Attempt ID already used by different inputs");
            const task=this.ownedTask(p,existing);
            if(!task&&this.admission(p,existing)?.state==="closed")throw Error("Original attempt was closed before admission; review a new attempt");
            if(!task&&this.admission(p,existing)?.state==="admitted")throw Error("Original admitted task is unavailable; reconcile its receipt");
            return task;
        };
        if(checkExisting())return {attempt:existing,...this.status(p,existing!)};
        if(existing?.useSavedModel)request={...request,useSavedModel:true};
        if(this.stores.tasks.getTombstone(taskId))throw Error("Original task history was pruned; do not resubmit");
        const plan=await this.preview(p,request);
        if(plan.inputHash!==request.expectedHash)throw new FolderEditConflict(["Clip input or workflow"]);
        if(queueId&&(!batch?.registered||plan.localQueue?.id!==queueId))throw new FolderEditConflict(["Fixed local prompt queue changed"]);
        request={...request,size:plan.input.size};
        // Resolve and archive external media outside the short authoring lock.
        // The frozen authoring and actual reference bytes are checked again
        // before publishing the durable admission journal under that lock.
        p=fresh(p);
        const refs:Array<{id:string;name:string;storageKey:string;mimeType:string;sha256:string;usage?:"first_frame"}>=plan.input.clip.references.map(r=>{
            const bytes=fs.readFileSync(resolveFolderPath(p.root,r.file));
            if(digest(bytes)!==r.sha256)throw new FolderEditConflict([r.file]);
            const mimeType=imageMime[path.extname(r.file).toLowerCase()];
            const archived=this.stores.media.store(bytes,{name:path.basename(r.file),mimeType,category:"input",storageKey:"image:folder-"+r.sha256,preserveExisting:true});
            if(archived.sha256!==r.sha256||!archived.mimeType.startsWith("image/"))throw Error("Reference archive mismatch");
            return {id:"picture-"+r.picture,name:r.name,storageKey:archived.storageKey,mimeType:archived.mimeType,sha256:r.sha256};
        });
        const tail=plan.input.tailFrame?await this.prepareTail(p,request.episodeId,request.clipId):undefined;
        if(plan.input.tailFrame&&(!tail||folderExecutionHash(tail.proof)!==folderExecutionHash(plan.input.tailFrame)))throw new FolderEditConflict(["Predecessor tail artifact changed"]);
        if(tail){
            const archived=this.stores.media.store(tail.png,{name:"continuity-first-frame.png",mimeType:"image/png",category:"input",storageKey:"image:folder-"+tail.proof.artifactSha256,preserveExisting:true});
            if(archived.sha256!==tail.proof.artifactSha256)throw Error("Tail reference archive mismatch");
            refs.push({id:"folder-first-frame",name:"Predecessor exact tail",storageKey:archived.storageKey,mimeType:archived.mimeType,sha256:tail.proof.artifactSha256,...{usage:"first_frame"}});
        }
        const admitted=withFolderLock(p.root,"admission:"+taskId,()=>{
            beforeAdmission?.();
            if(pendingFolderJournals(p.root).length)throw Error("An unfinished authoring transaction exists; finish it before admission");
            p=fresh(p);
            if(p.episodes[request.episodeId]?.archivedAt)throw Error("分集已归档，只读；请先取消归档："+request.episodeId);
            if(folderClipArchived(p,request.episodeId,request.clipId))throw Error("段已归档，只读；请先取消归档："+request.clipId);
            assertFolderContinuityExecutable(p,request.episodeId,request.clipId,{allowTailFrame:true});
            this.assertTailBasis(p,plan.input);
            if(folderExecutionHash(folderClipInput(p,request.episodeId,request.clipId))!==folderExecutionHash(plan.input.clip))throw new FolderEditConflict(["Clip input"]);
            if(request.useSavedModel&&this.savedModel(p,request.episodeId,request.clipId)!==request.model)throw new FolderEditConflict(["Saved Clip model changed"]);
            if(this.target(request.model).routeHash!==plan.input.routeHash)throw new FolderEditConflict(["Engine route"]);
            history=readFolderHistory(p,request.episodeId,request.clipId);
            existing=history.attempts.find(a=>a.id===request.attemptId);
            if(checkExisting())return {attempt:existing,...this.status(p,existing!)};
            for(const a of history.attempts){
                if(a.id===request.attemptId)continue;
                const status=this.status(p,a,history.takes.some(t=>t.attemptId===a.id));
                if((status.status==="relocated"&&!history.takes.some(t=>t.attemptId===a.id))||status.pending||["queued","running","awaiting_confirmation"].includes(status.status))throw Error("Original Clip task still requires reconciliation: "+a.taskId);
            }
            if(this.stores.tasks.get(taskId))throw Error("Task identity already occupied");
            if(request.selectIfUnchanged&&folderSelectionVersion(p,request.episodeId,request.clipId)!==request.selectIfUnchanged.selectionVersion)throw new FolderEditConflict(["Clip selection changed since preview"]);
            const attempt:FolderAttempt=existing??{version:1,kind:"attempt",id:request.attemptId,projectId:p.project.id,scope,taskId,createdAt:new Date().toISOString(),input:plan.input,inputHash:plan.inputHash,...(request.useSavedModel?{useSavedModel:true as const}:{}),...(request.selectIfUnchanged?{selectIfUnchanged:request.selectIfUnchanged}:{})};
            const target=this.target(request.model).target;
            if(queueId&&(!batch?.registered||batch.model!==target.model||batch.base!==target.baseUrl.replace(/\/+$/,"").replace(/\/v1$/i,"")))
                throw new FolderEditConflict(["Fixed local queue admission route changed"]);
            // Only attempts which were reserved before writing their immutable
            // journal can later establish non-admission. A pre-upgrade journal
            // without a receipt may resume unchanged but cannot be closed by absence.
            if(!existing||this.admission(p,attempt))this.stores.tasks.reserveFolderAdmission(taskId,scope,attempt.id,attempt.inputHash);
            // Intent is durable before the runtime task can become successful.
            // It records the original authorized root, not a later copied folder.
            this.stores.tasks.reserveFolderCaptureIntent({taskId,root:p.root,projectId:p.project.id,episodeId:request.episodeId,clipId:request.clipId,attemptId:attempt.id,scope,inputHash:attempt.inputHash,selectionVersion:attempt.selectIfUnchanged?.selectionVersion});
            appendFolderHistory(p,attempt);
            return {attempt,target};
        });
        if("status" in admitted)return admitted;
        const {attempt,target}=admitted;
        // The immutable unresolved attempt now fences a structural split.
        // Preserve prior media without holding the authoring lock.
        preserveFolderSelection(p,request.episodeId,request.clipId);
        const result=await this.generation.start({mode:"video",executionOnly:true,model:request.model,prompt:plan.input.clip.compiledPrompt,references:refs,
            seconds:String(plan.input.clip.seconds),sourceClipTiming:true,size:request.size,workflowRevisionPin:{model:request.model,baseUrl:normalizeWorkflowEngineUrl(target.baseUrl),engineModel:target.model,revision:plan.input.workflowRevision},
            ...(batch&&batchPlanId&&batch.model===target.model&&batch.base===target.baseUrl.replace(/\/+$/,"").replace(/\/v1$/i,"")
                ?{folderBatchJournal:{binding:batch.binding,planId:batchPlanId},...(batch.registered?{canvasBatch:batch.binding,...(queueId?{fixedLocalPromptQueue:queueId}:{})}:{})}:{}),
            folderExecution:{scope,attemptId:attempt.id,inputHash:attempt.inputHash,...(attempt.input.tailFrame?{requiredFirstFrameSha256:attempt.input.tailFrame.artifactSha256}:{})},idempotencyKey:taskId,clientTaskId:taskId},{productionManaged:true});
        if(result.taskId!==taskId||!this.ownedTask(p,attempt))throw Error("Executor returned a different task; check original receipt");
        return {attempt,...this.status(p,attempt)};
    }
    closeUnsubmitted(project:FolderProject,request:z.infer<typeof folderAttemptInput>){
        const p=fresh(project),history=readFolderHistory(p,request.episodeId,request.clipId),a=history.attempts.find(a=>a.id===request.attemptId);
        if(!a||history.takes.some(t=>t.attemptId===a.id)||this.ownedTask(p,a)||!this.admission(p,a))throw Error("Original executor cannot prove non-admission; reconcile the original receipt");
        this.stores.tasks.closeFolderAdmission(a.taskId,a.scope,a.id,a.inputHash);
        this.stores.tasks.settleFolderCaptureIntent(a.taskId,"terminal","closed_unsubmitted");
        return {attempt:a,...this.status(p,a)};
    }
    async reclaim(project:FolderProject,request:z.infer<typeof folderAttemptInput>){
        const a=readFolderHistory(project,request.episodeId,request.clipId).attempts.find(a=>a.id===request.attemptId);
        const task=a&&this.ownedTask(project,a);
        if(!a||!task||!this.reclaimTask||!(videoSubmissionNeedsReconciliation(task,this.stores.tasks.events(task.id))||archivedVideoReceipt(task)))throw Error("No original task eligible for reconciliation");
        await this.reclaimTask(task);
        return {attempt:a,...this.status(project,a)};
    }
    private executionEvidence(attempt:FolderAttempt,task:RuntimeTask){
        if(task.status!=="succeeded")throw Error("Task has not produced a successful archived video");
        const events=this.stores.tasks.events(task.id);
        const accepted=events.findLast(e=>e.type==="engine_submitted"),request=accepted&&events.findLast(e=>e.type==="engine_video_request"&&e.id<accepted.id&&e.payload.requestId===accepted.payload.requestId);
        if(!accepted||!request||typeof accepted.payload.engineTaskId!=="string"||typeof request.payload.requestId!=="string"||accepted.payload.workflowRevision!==attempt.input.workflowRevision||
            request.payload.workflowRevision!==attempt.input.workflowRevision||request.payload.model!==attempt.input.engineModel||request.payload.channelId!==attempt.input.channelId||
            folderExecutionHash([request.payload.channelId,request.payload.baseUrl,request.payload.model])!==attempt.input.routeHash)throw Error("Original engine receipt does not verify the pinned workflow");
        const diagnostic=events.findLast(e=>e.type==="engine_reference_fingerprints"&&e.id<request.id&&e.payload.requestId===request.payload.requestId);
        const refs=Array.isArray(diagnostic?.payload.references)?diagnostic.payload.references.map(record):[];
        const expected=[...attempt.input.clip.references.map(r=>r.sha256),...(attempt.input.tailFrame?[attempt.input.tailFrame.artifactSha256]:[])];
        if(JSON.stringify(refs.map(r=>r.sha256))!==JSON.stringify(expected)||refs.some(r=>typeof r.slot!=="string")||attempt.input.tailFrame&&(refs.at(-1)?.slot!=="first_frame"||refs.slice(0,-1).some(r=>r.slot==="first_frame")))throw Error("Actual engine reference order or digest is unverified");
        const mediaRows=Array.isArray(task.result?.media)?task.result.media.map(record).filter(m=>typeof m.storageKey==="string"&&String(m.mimeType).startsWith("video/")):[];
        if(mediaRows.length!==1)throw Error("Original task has no unique archived video");
        const media=this.stores.media.meta(String(mediaRows[0].storageKey));
        if(!media||!media.sha256||!["video/mp4","video/webm"].includes(media.mimeType))throw Error("Original video archive missing digest or unsupported format");
        return {media,engineTaskId:accepted.payload.engineTaskId,requestId:request.payload.requestId,actualReferences:refs.map(r=>({slot:String(r.slot),sha256:String(r.sha256)}))};
    }
    capture(project:FolderProject,request:z.infer<typeof folderAttemptInput>){
        const p=fresh(project),history=readFolderHistory(p,request.episodeId,request.clipId),a=history.attempts.find(a=>a.id===request.attemptId);
        if(!a)throw Error("Unknown attempt");
        const previous=history.takes.find(t=>t.attemptId===a.id);
        if(previous){if(hashFolderFile(p.root,previous.file)!==previous.sha256)throw Error("Archived take has changed");return previous;}
        const task=this.ownedTask(p,a);
        if(!task)throw Error("Original task unavailable in this folder's Backend");
        const {media,engineTaskId,requestId,actualReferences}=this.executionEvidence(a,task);
        const file=importFolderVideo(p.root,media.filePath,media.sha256!,media.mimeType==="video/webm"?"webm":"mp4");
        const take:FolderTake={version:1,kind:"take",id:a.id,projectId:p.project.id,episodeId:request.episodeId,clipId:request.clipId,createdAt:task.updatedAt,file,sha256:media.sha256!,source:"execution",attemptId:a.id,taskId:a.taskId,inputHash:a.inputHash,engineTaskId,requestId,actualReferences};
        appendFolderHistory(p,take);return take;
    }
    /** Capture confirmed archived successes only. Never call generation,
     * reconciliation, engine startup or submit while settling this journal. */
    settleCaptureIntents(limit=20){
        for(const taskId of this.stores.tasks.listFolderCapturePending(limit)){
            const intent=this.stores.tasks.folderCaptureIntent(taskId),task=this.stores.tasks.get(taskId);
            if(!intent||!task||!(intent.state==="pending"||intent.state==="blocked"))continue;
            if(task.status!=="succeeded"){
                // Failed can still be an uncertain upstream/archived receipt;
                // explicit reconciliation may later restore success.
                if(task.status==="failed"||videoSubmissionNeedsReconciliation(task,this.stores.tasks.events(task.id))||archivedVideoReceipt(task)) {
                    this.stores.tasks.settleFolderCaptureIntent(taskId,"blocked","Original task is not yet verified successful");
                }else this.stores.tasks.settleFolderCaptureIntent(taskId,"terminal",task.status);
                continue;
            }
            try{
                // Never follow a path that was redirected after the user
                // authorized opening the original local project.
                if(fs.realpathSync(intent.root)!==intent.root)throw Error("Original folder root is redirected");
                const p=readFolderProject(intent.root,{includeSourceFiles:true});
                if(p.project.id!==intent.projectId||this.scopeOf(p)!==intent.scope)throw Error("Original folder identity unavailable or changed");
                const a=readFolderHistory(p,intent.episodeId,intent.clipId).attempts.find(a=>a.id===intent.attemptId);
                if(!a||a.taskId!==taskId||a.inputHash!==intent.inputHash||a.selectIfUnchanged?.selectionVersion!==intent.selectionVersion||!this.ownedTask(p,a))throw Error("Original folder capture receipt unavailable or changed");
                const take=this.capture(p,intent);
                const evidence=this.executionEvidence(a,task);
                if(take.source!=="execution"||take.taskId!==taskId||take.inputHash!==intent.inputHash||take.engineTaskId!==evidence.engineTaskId||take.requestId!==evidence.requestId||take.sha256!==evidence.media.sha256||folderExecutionHash(take.actualReferences)!==folderExecutionHash(evidence.actualReferences))throw Error("Captured take does not match original archived receipt");
                if(!intent.selectionVersion){
                    this.stores.tasks.settleFolderCaptureIntent(taskId,"captured");
                    continue;
                }
                // Validate frozen creative inputs and clip-specific selection
                // under the SAME cooperative lock used by manual adoption.
                // A stale result remains in portable history.
                try{
                    const selection={file:take.file,sha256:take.sha256,takeId:take.id},basis={selectionVersion:intent.selectionVersion};
                    if(folderSelectionCommitted(p.root,intent.episodeId,intent.clipId,selection,basis,p.project.id)){
                        this.stores.tasks.settleFolderCaptureIntent(taskId,"selected");
                        continue;
                    }
                    selectFolderVideo(p.root,intent.episodeId,intent.clipId,selection,basis,p.project.id,
                        cur=>preserveFolderSelection(cur,intent.episodeId,intent.clipId),cur=>{
                        if(cur.episodes[intent.episodeId]?.archivedAt)throw new FolderEditConflict(["分集已归档，历史候选保留"]);
                        let currentHash:string;
                        try{currentHash=folderExecutionHash(folderClipInput(cur,intent.episodeId,intent.clipId));}
                        catch{throw new FolderEditConflict(["Clip input unavailable"]);}
                        if(currentHash!==folderExecutionHash(a.input.clip))throw new FolderEditConflict(["Clip input changed"]);
                        if(a.useSavedModel&&this.savedModel(cur,intent.episodeId,intent.clipId)!==a.input.model)throw new FolderEditConflict(["Saved Clip model changed"]);
                        if(!this.tailBasisCurrent(cur,a.input))throw new FolderEditConflict(["Predecessor selected take changed"]);
                    });
                    this.stores.tasks.settleFolderCaptureIntent(taskId,"selected");
                }catch(error){
                    if(!(error instanceof FolderEditConflict))throw error;
                    this.stores.tasks.settleFolderCaptureIntent(taskId,"selection-skipped",error.message);
                }
            }catch(error){
                this.stores.tasks.settleFolderCaptureIntent(taskId,"blocked",error instanceof Error?error.message:String(error));
            }
        }
    }
    flushBatchReports(limit=12):Promise<void>{
        if(this.journalFlight)return this.journalFlight;
        this.journalFlight=(async()=>{
            const {ids,cursor}=this.stores.tasks.listPendingFolderBatchReportIds(this.journalCursor,limit);
            this.journalCursor=cursor;
            await Promise.allSettled(ids.map(id=>reportFolderCapture(this.stores,id)));
        })().finally(()=>{this.journalFlight=undefined;});
        return this.journalFlight;
    }
    startCaptureWorker(intervalMs=3000){
        const tick=()=>{try{this.settleCaptureIntents();void this.flushBatchReports().catch(()=>{});}catch(error){console.error("Folder capture worker:",error);}};
        // First tick uses persisted receipts, including completed tasks from
        // the previous Backend. No browser/session is needed.
        const timer=setInterval(tick,intervalMs);
        timer.unref();
        const initial=setTimeout(tick,0);initial.unref();
        return ()=>{clearTimeout(initial);clearInterval(timer);};
    }

    adopt(project:FolderProject,request:z.infer<typeof folderAdoptInput>){
        const p=fresh(project),history=readFolderHistory(p,request.episodeId,request.clipId),take=history.takes.find(t=>t.id===request.takeId);
        if(!take||hashFolderFile(p.root,take.file)!==take.sha256)throw Error("Take media unavailable or changed");
        const basis=request.selectionVersion?{selectionVersion:request.selectionVersion}:request.selectionHash!;
        return selectFolderVideo(p.root,request.episodeId,request.clipId,{file:take.file,sha256:take.sha256,takeId:take.id},basis,p.project.id,current=>preserveFolderSelection(current,request.episodeId,request.clipId));
    }
    localTake(project:FolderProject,request:z.infer<typeof folderTargetInput>){return preserveFolderSelection(fresh(project),request.episodeId,request.clipId);}
}

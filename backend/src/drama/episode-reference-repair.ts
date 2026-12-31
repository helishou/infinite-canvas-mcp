import {createHash} from "node:crypto";
import {z} from "zod";
import {canonicalProduction,productionNumbering} from "@basketikun/canvas-agent/drama/production-contract";
import {compileReferenceSubmission,previewReferenceCitationRepair,REFERENCE_PROMPT_IDENTITY_ISSUE,type ReferenceCitationRepair} from "@basketikun/canvas-agent/reference-contract";
import {withProjectRead} from "../stores/canvas-project-storage.js";
import {segmentExecutionIndex} from "./segment-execution.js";
import {clipPromptBasis} from "./episode-checkout.js";
import {videoSubmissionNeedsReconciliation} from "../canvas/video-submission-recovery.js";
import {preserveReadyPromptAfterReferenceRecheck} from "../segment-prompt-events.js";
import type {EpisodeProductionService} from "./production.js";
import type {CanvasOperation} from "../canvas/project-ops.js";
import type {CanvasCommit} from "../canvas/collaboration.js";
const id=z.string().min(1).max(256),sha=z.string().regex(/^[a-f0-9]{64}$/);
const digest=(v:unknown)=>createHash("sha256").update(canonicalProduction(v)).digest("hex");
export const referenceRepairRequest=z.object({targetIds:z.array(id).min(1).max(500).optional()}).strict();
const rowSchema=z.object({targetId:id,nodeId:id,segmentId:id,basis:sha,patchHash:sha}).strict();
const planBody=z.object({version:z.literal(1),episodeId:id,canvasId:id,revision:z.number().int().nonnegative(),canvasRevision:z.number().int().nonnegative(),targets:z.array(rowSchema).min(1).max(500)}).strict();
export const referenceRepairPlan=planBody.extend({planId:sha}).strict();
export const referenceRepairApply=z.object({editOnly:z.literal(true),plan:referenceRepairPlan}).strict();

function collect(service:EpisodeProductionService,episodeId:string,targetIds?:string[]){
    const db=service.storageDatabase(),record=service.getForRead(episodeId),owner=service.ownerIdentity(episodeId),director=record.draft.director;
    if(owner.kind!=="episode"||owner.id!==episodeId||record.archivedAt||!director)throw Error("请选择当前未归档正式分集");
    const canvasId=service.episodeInfo(episodeId).canvasId,project=canvasId?db.getCanvasProject(canvasId):null;
    if(!project)throw Error("缺少正式制作画布");
    const all=productionNumbering(director.source).clips.map(c=>c.segmentId),wanted=targetIds??all;
    if(wanted.length>500)throw Error("Reference repair requires at most 500 explicit targets");
    if(new Set(wanted).size!==wanted.length||wanted.some(t=>!all.includes(t)))throw Error("正式 Clip ID 不存在或重复");
    const index=segmentExecutionIndex(project.nodes,owner,{targetIds:new Set(wanted)}),audit=service.referenceAudit(episodeId,wanted,false);
    const occupied=new Set(service.targetOccupancy(episodeId,wanted).map(r=>r.targetId.replace(/^segment:/,"")));
    const locked=new Set((Array.isArray(director.source.segments)?director.source.segments:[]).filter((r:any)=>r.locked===true).map((r:any)=>String(r.id)));
    const rows:Array<{targetId:string;status:"unchanged"|"repairable"|"author_review"|"blocked";conflicts:ReferenceCitationRepair["conflicts"];moves:ReferenceCitationRepair["moves"];reason?:string;beforePromptHash?:string;afterPromptHash?:string}>=[];
    const targets:z.infer<typeof rowSchema>[]=[],operations:CanvasOperation[]=[];
    for(const targetId of wanted){
        const live=index.byTarget.get(targetId);
        const basic={targetId,conflicts:[],moves:[]};
        if(!live||index.ambiguous.has(targetId)){rows.push({...basic,status:"blocked",reason:"当前正式段没有唯一画布落点"});continue;}
        const taskIds=[live.taskId,live.parentTaskId,live.nodeTaskId].filter(Boolean);
        const uncertain=taskIds.some(taskId=>{const t=db.getTask(taskId);return !t||["queued","running","awaiting_confirmation"].includes(t.status)||videoSubmissionNeedsReconciliation(t,db.listTaskEvents(taskId));});
        if(occupied.has(targetId)||locked.has(targetId)||uncertain){rows.push({...basic,status:"blocked",reason:"原任务未结束或当前段已锁定"});continue;}
        const check=previewReferenceCitationRepair(project,live.clip);
        const other=audit.issues.filter(i=>(i.clipId===targetId||!i.clipId)&&i.severity==="error"&&i.code!==REFERENCE_PROMPT_IDENTITY_ISSUE);
        if(check.status==="unchanged"){
            if(other.length)rows.push({...basic,status:"blocked",reason:other.map(i=>i.message).join("；")});
            else if(audit.issues.some(i=>i.clipId===targetId&&i.code===REFERENCE_PROMPT_IDENTITY_ISSUE))rows.push({...basic,status:"author_review",reason:"缺少可核验的旧引用依据"});
            else rows.push({...basic,status:"unchanged"});
            continue;
        }
        if(check.status==="author_review"){rows.push({...basic,status:check.status,conflicts:check.conflicts});continue;}
        // Formal projection and archived reference bytes must already agree.
        // Any unrelated error is retained; this operation does not repair assets.
        if(other.some(i=>i.area!=="prompt")){rows.push({...basic,status:"blocked",reason:other.map(i=>i.message).join("；")});continue;}
        const patch=check.patch!;
        const before=String(live.clip.prompt||""),after=patch.prompt??before;
        const verified=compileReferenceSubmission(project,{...live.clip,...patch},{strictAuthoredReferences:true});
        if(verified.issues.some(i=>i.severity==="error")||other.some(i=>i.area==="prompt"&&i.code==="PROMPT_EMPTY")){
            rows.push({...basic,status:"blocked",reason:"修复后仍有正文校验错误"});continue;
        }
        const basis=clipPromptBasis(director.source,targetId,project,live.nodeId,live.clip,db);
        // Include the complete saved evidence, not only normal input hash
        // which deliberately excludes the stale citation baseline.
        const inputHash=digest([basis.basis,live.clip,record.revision]);
        const operation={type:"update_h3_segment" as const,nodeId:live.nodeId,segmentId:live.segmentId,patch:{
            ...patch,...((after!==before&&(live.clip.resultStorageKey||live.clip.result))?{inputOutdated:true}:{})}};
        operations.push(operation);
        targets.push({targetId,nodeId:live.nodeId,segmentId:live.segmentId,basis:inputHash,patchHash:digest(operation.patch)});
        rows.push({...basic,status:"repairable",moves:check.moves,beforePromptHash:digest(before),afterPromptHash:digest(after)});
    }
    const body={version:1 as const,episodeId,canvasId:project.id,revision:record.revision,canvasRevision:Number(project.revision),targets};
    return {rows,plan:targets.length?{...body,planId:digest(body)}:null,operations,mediaSubmitted:false as const};
}
export function previewEpisodeReferenceRepair(service:EpisodeProductionService,episodeId:string,request:z.infer<typeof referenceRepairRequest>){
    return withProjectRead(service.storageDatabase().db,()=>{
        const {operations:_internal,...report}=collect(service,episodeId,request.targetIds);
        return {ok:true,...report,summary:{total:report.rows.length,repairable:report.rows.filter(r=>r.status==="repairable").length,authorReview:report.rows.filter(r=>r.status==="author_review").length,blocked:report.rows.filter(r=>r.status==="blocked").length}};
    });
}
export function applyEpisodeReferenceRepair(service:EpisodeProductionService,episodeId:string,input:z.infer<typeof referenceRepairApply>){
    const {planId,...body}=input.plan;
    if(body.episodeId!==episodeId||digest(body)!==planId||new Set(body.targets.map(r=>r.targetId)).size!==body.targets.length)
        throw Error("Reference repair plan identity/digest mismatch");
    const db=service.storageDatabase(),operationId="reference-repair-"+planId,scope="episode-reference-repair:"+episodeId,commits:CanvasCommit[]=[];
    db.db.exec("BEGIN IMMEDIATE");
    try{
        const receipt=db.getOperationReceipt(operationId,scope,planId);
        if(receipt){db.db.exec("COMMIT");return {...receipt,replayed:true};}
        if(db.getOperationReceiptHash(operationId,scope))throw Error("Reference repair operation ID already used");
        const fresh=collect(service,episodeId,body.targets.map(t=>t.targetId));
        if(!fresh.plan||fresh.plan.planId!==planId)
            throw Object.assign(new Error("Reference repair evidence changed; preview again"),{code:"CLIP_CANVAS_REVISION_CHANGED"});
        const before=db.getCanvasProject(body.canvasId)!;
        const result=db.applyCanvasProjectOperations(body.canvasId,body.canvasRevision,fresh.operations,{operationId,runtimeWrite:true,withinTransaction:true,deferredCommits:commits,strictRevision:true,source:{kind:"system",clientId:"production:reference-repair",label:"核对并修复引用编号"}});
        const owner={kind:"episode" as const,id:episodeId},wanted=new Set(body.targets.map(r=>r.targetId));
        const previous=segmentExecutionIndex(before.nodes,owner,{targetIds:wanted}),next=segmentExecutionIndex(result.project.nodes,owner,{targetIds:wanted});
        for(const target of body.targets){
            const old=previous.byTarget.get(target.targetId),current=next.byTarget.get(target.targetId);
            if(!old||!current||current.nodeId!==old.nodeId||current.segmentId!==old.segmentId)throw Error("Reference repair target changed");
            const ignore=(c:Record<string,unknown>)=>{const {prompt,productionClipProjection,referencePromptBaseline,inputOutdated,...rest}=c;const {referencePromptBaseline:_baseline,...projection}=productionClipProjection as Record<string,unknown>;return {...rest,productionClipProjection:projection};};
            if(digest(ignore(old.clip))!==digest(ignore(current.clip)))throw Error("Reference repair changed protected Clip fields");
            if(compileReferenceSubmission(result.project,current.clip,{strictAuthoredReferences:true}).issues.some(i=>i.severity==="error"))throw Error("Reference repair readback failed");
            preserveReadyPromptAfterReferenceRecheck(db.db,episodeId,target.targetId);
        }
        const saved={ok:true,episodeId,planId,repaired:body.targets.length,targets:[...wanted],canvasRevision:result.revision,mediaSubmitted:false,mediaAuthorized:false};
        db.putOperationReceipt(operationId,scope,planId,saved);db.db.exec("COMMIT");
        for(const commit of commits)db.notifyCanvasCommit(commit);
        return saved;
    }catch(error){if(db.db.isTransaction)db.db.exec("ROLLBACK");throw error;}
}

import {createHash} from "node:crypto";
import {z} from "zod";
import {canonicalProduction,productionNumbering,isSubjectPromptAssembly} from "@basketikun/canvas-agent/drama/production-contract";
import {compileReferenceSubmission,previewReferenceCitationRepair,referenceCitationReviewEvidence,referencePromptCorrectionPatch,authoredPromptForWrite,REFERENCE_PROMPT_IDENTITY_ISSUE,type ReferenceCitationRepair} from "@basketikun/canvas-agent/reference-contract";
import {withProjectRead} from "../stores/canvas-project-storage.js";
import {segmentExecutionIndex} from "./segment-execution.js";
import {clipPromptBasis} from "./episode-checkout.js";
import {videoSubmissionNeedsReconciliation} from "../canvas/video-submission-recovery.js";
import {completeAuthorizedPromptWrite,preserveReadyPromptAfterReferenceRecheck} from "../segment-prompt-events.js";
import {selectedVideoArchiveDigest} from "../canvas/archived-media-digest.js";
import {formalClipScheduleIssue,projectWriterDialogue,validateH3SixSectionPrompt,writerSpeechIssue} from "@basketikun/canvas-agent/drama/segment-writer";
import {rows as sourceRows} from "./clip-storyboard.js";
import {matchesSourceClipTiming,sourceClipTiming} from "./clip-timing.js";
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
const authorEdit=z.object({targetId:id,basis:sha,prompt:z.string().refine(value=>!!value.trim(),"Prompt must not be empty"),reviewedCitations:z.array(z.object({token:id,slotId:id}).strict()).min(1).max(200).optional()}).strict();
export const referenceAuthorApply=z.object({editOnly:z.literal(true),edits:z.array(authorEdit).min(1).max(500)}).strict();

type ReviewEvidence={clipNumber:number;nodeId:string;segmentId:string;prompt:string;promptBasis:string;authorBasis?:string;
    citationEvidence:ReturnType<typeof referenceCitationReviewEvidence>;archives:Array<{storageKey:string;sha256:string|null;mimeType:string|null;verified:boolean}>;
    shots:Record<string,any>[];utterances:Record<string,any>[];narrativeScenes:Record<string,any>[];dialogue:ReturnType<typeof projectWriterDialogue>;
    auditIssues:ReturnType<EpisodeProductionService["referenceAudit"]>["issues"];authorBlockedReasons:string[]};
type RepairRow={targetId:string;status:"unchanged"|"repairable"|"author_review"|"blocked";conflicts:ReferenceCitationRepair["conflicts"];moves:ReferenceCitationRepair["moves"];reason?:string;beforePromptHash?:string;afterPromptHash?:string}&Partial<ReviewEvidence>;

function projectionOf(clip:Record<string,unknown>){
    const value=clip.productionClipProjection;
    return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
const conflict=(targetId:string,message:string)=>Object.assign(new Error(`${targetId}: ${message}`),{code:"CLIP_CANVAS_REVISION_CHANGED",details:{targetId}});


function collect(service:EpisodeProductionService,episodeId:string,targetIds?:string[],review=false){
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
    const rows:RepairRow[]=[];
    const archiveCache=new Map<string,ReviewEvidence["archives"][number]>();
    // Use the same authoritative saved writer state as the formal prompt write;
    // do not fence off every historical video or completed provider attempt.
    const promptStates=new Map((db.db.prepare("SELECT segment_id,prompt_status,task_id FROM episode_segment_prompt_states WHERE episode_id=?").all(episodeId) as Array<{segment_id:string;prompt_status:string;task_id:string|null}>).map(row=>[row.segment_id,row]));
    const archivesFor=(evidence:ReviewEvidence["citationEvidence"])=>[...new Set([
        ...evidence.references.flatMap(r=>r.storageKey?[r.storageKey]:[]),
        ...evidence.citations.flatMap(c=>c.original?.archiveKeys||[]),
    ])].sort().map(storageKey=>{
        if(!archiveCache.has(storageKey)){
            const media=db.getMediaFile(storageKey),sha256=selectedVideoArchiveDigest(media);
            archiveCache.set(storageKey,{storageKey,sha256,mimeType:media?.mimeType||null,verified:!!sha256});
        }
        return archiveCache.get(storageKey)!;
    });
    const formal=productionNumbering(director.source).clips;
    const enrich=(r:RepairRow,live:NonNullable<ReturnType<typeof index.byTarget.get>>):RepairRow=>{
        if(!review||r.status!=="author_review")return r;
        const segment=sourceRows(director.source.segments).find(s=>s.id===r.targetId);
        const byShotId=new Map(sourceRows(director.source.shots).map(s=>[String(s.id),s]));
        const shotIds=Array.isArray(segment?.shot_ids)?segment.shot_ids.map(String):[];
        const shots=shotIds.flatMap((id:string)=>byShotId.has(id)?[byShotId.get(id)!]:[]),prompt=String(live.clip.prompt||"");
        const citationEvidence=referenceCitationReviewEvidence(project,live.clip),archives=archivesFor(citationEvidence);
        const ids=new Set(shots.map(s=>String(s.id))),utteranceIds=new Set(shots.flatMap(s=>sourceRows(s.utterance_refs).map(u=>String(u.utteranceId))));
        const utterances=sourceRows(director.source.utterances).filter(u=>utteranceIds.has(String(u.id))||ids.has(String(u.start?.shotId||u.shot_id||""))||ids.has(String(u.end?.shotId||"")));
        const occurrences=new Set(shots.map(s=>String(s.source_scene_id||"")));
        const narrativeScenes=sourceRows(director.source.script_scenes).filter(s=>occurrences.has(String(s.id)));
        const dialogue=projectWriterDialogue(director.source,shots,Number(director.source.fps_num||24)/Number(director.source.fps_den||1));
        const {basis:promptBasis}=clipPromptBasis(director.source,r.targetId,project,live.nodeId,live.clip,db);
        const auditIssues=audit.issues.filter(i=>i.clipId===r.targetId||!i.clipId);
        const authorBlockedReasons=auditIssues.filter(i=>i.severity==="error"&&i.area!=="prompt").map(i=>i.message);
        if(!shotIds.length||shots.length!==shotIds.length||new Set(shotIds).size!==shotIds.length)authorBlockedReasons.push("正式镜头缺失或重复，无法核对作者正文");
        if(citationEvidence.references.some(ref=>!ref.storageKey||!archives.some(a=>a.storageKey===ref.storageKey&&a.verified&&a.mimeType?.startsWith(ref.mediaType+"/"))))authorBlockedReasons.push("当前正式参考缺少可验证的归档证据");
        if(isSubjectPromptAssembly(director.source)&&!matchesSourceClipTiming(live.clip,sourceClipTiming(director.source,{id:r.targetId,shotIds})))authorBlockedReasons.push("正式镜头分组或逐镜时长与画布不同，先核对正式分镜");
        const projection=projectionOf(live.clip);
        const evidence={clipNumber:formal.find(c=>c.segmentId===r.targetId)!.clipNumber,nodeId:live.nodeId,segmentId:live.segmentId,prompt,promptBasis,citationEvidence,archives,shots,utterances,narrativeScenes,dialogue,auditIssues,authorBlockedReasons};
        // Source reference identity, exact bytes, original saved citation evidence and the narrative context the reviewer saw.
        // Exclude unrelated Canvas revision and selected result/task changes: the write-time occupancy check is authoritative.
        const authorBasis=authorBlockedReasons.length?undefined:digest([episodeId,project.id,r.targetId,evidence.promptBasis,projection.referencePromptBaseline,live.clip.referencePromptBaseline,live.clip.storyboardPromptCues,citationEvidence,archives,narrativeScenes,utterances,dialogue]);
        return {...r,...evidence,...(authorBasis?{authorBasis}:{})};
    };
    const targets:z.infer<typeof rowSchema>[]=[],operations:CanvasOperation[]=[];
    for(const targetId of wanted){
        const live=index.byTarget.get(targetId);
        const basic={targetId,...(review?{clipNumber:formal.find(c=>c.segmentId===targetId)!.clipNumber}:{}),conflicts:[],moves:[]};
        if(!live||index.ambiguous.has(targetId)){rows.push({...basic,status:"blocked",reason:"当前正式段没有唯一画布落点"});continue;}
        const taskIds=[live.taskId,live.parentTaskId,live.nodeTaskId].filter(Boolean);
        const uncertain=taskIds.some(taskId=>{const t=db.getTask(taskId);return !t||["queued","running","awaiting_confirmation"].includes(t.status)||videoSubmissionNeedsReconciliation(t,db.listTaskEvents(taskId));});
        const promptState=promptStates.get(targetId),promptTask=promptState?.task_id?db.getTask(promptState.task_id):null;
        const promptOccupied=promptState&&(["queued","running"].includes(promptState.prompt_status)||(promptState.task_id&&(!promptTask||["queued","running","awaiting_confirmation"].includes(promptTask.status))));
        if(occupied.has(targetId)||locked.has(targetId)||uncertain||review&&promptOccupied){rows.push({...basic,status:"blocked",reason:"原任务未结束或当前段已锁定"});continue;}
        const check=previewReferenceCitationRepair(project,live.clip);
        const other=audit.issues.filter(i=>(i.clipId===targetId||!i.clipId)&&i.severity==="error"&&i.code!==REFERENCE_PROMPT_IDENTITY_ISSUE);
        if(check.status==="unchanged"){
            if(other.length)rows.push({...basic,status:"blocked",reason:other.map(i=>i.message).join("；")});
            else if(audit.issues.some(i=>i.clipId===targetId&&i.code===REFERENCE_PROMPT_IDENTITY_ISSUE))rows.push(enrich({...basic,status:"author_review",reason:"缺少可核验的旧引用依据"},live));
            else rows.push({...basic,status:"unchanged"});
            continue;
        }
        if(check.status==="author_review"){rows.push(enrich({...basic,status:check.status,conflicts:check.conflicts},live));continue;}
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
    return {rows,plan:targets.length?{...body,planId:digest(body)}:null,operations,episodeId,canvasId:project.id,revision:record.revision,canvasRevision:Number(project.revision),mediaSubmitted:false as const};
}
export function previewEpisodeReferenceRepair(service:EpisodeProductionService,episodeId:string,request:z.infer<typeof referenceRepairRequest>){
    return withProjectRead(service.storageDatabase().db,()=>{
        const {operations:_internal,...report}=collect(service,episodeId,request.targetIds);
        return {ok:true,...report,summary:{total:report.rows.length,repairable:report.rows.filter(r=>r.status==="repairable").length,authorReview:report.rows.filter(r=>r.status==="author_review").length,blocked:report.rows.filter(r=>r.status==="blocked").length}};
    });
}
export function previewEpisodeAuthorReview(service:EpisodeProductionService,episodeId:string,request:z.infer<typeof referenceRepairRequest>){
    return withProjectRead(service.storageDatabase().db,()=>{
        const {operations:_internal,...report}=collect(service,episodeId,request.targetIds,true);
        return {ok:true,...report,mediaAuthorized:false,summary:{total:report.rows.length,repairable:report.rows.filter(r=>r.status==="repairable").length,authorReview:report.rows.filter(r=>r.status==="author_review").length,authorEditable:report.rows.filter(r=>!!r.authorBasis).length,blocked:report.rows.filter(r=>r.status==="blocked").length}};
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

/** Apply only current Agent-authored prose for explicitly reviewed references.
 * The edit cannot adopt otherwise unrelated assets or alter the formal screenplay.
 * The entire batch validates against one locked snapshot before the first write. */
export function applyEpisodeAuthorReview(service:EpisodeProductionService,episodeId:string,input:z.infer<typeof referenceAuthorApply>){
    const wanted=new Set(input.edits.map(e=>e.targetId));
    if(wanted.size!==input.edits.length)throw Error("Author review target IDs must be unique");
    // A frozen explicit edit request is idempotent even after new task progress or source changes.
    const requestHash=digest([episodeId,input]);
    const db=service.storageDatabase(),operationId="reference-author-"+requestHash,scope="episode-reference-author:"+episodeId,commits:CanvasCommit[]=[];
    db.db.exec("BEGIN IMMEDIATE");
    try{
        const receipt=db.getOperationReceipt(operationId,scope,requestHash);
        if(receipt){db.db.exec("COMMIT");return {...receipt,replayed:true};}
        if(db.getOperationReceiptHash(operationId,scope))throw Error("Author review operation ID already used");
        const fresh=collect(service,episodeId,[...wanted],true),rowsById=new Map(fresh.rows.map(r=>[r.targetId,r]));
        const before=db.getCanvasProject(fresh.canvasId)!,owner={kind:"episode" as const,id:episodeId};
        const currentRecord=service.getForRead(episodeId),source=currentRecord.draft.director!.source;
        const index=segmentExecutionIndex(before.nodes,owner,{targetIds:wanted});
        const operations:CanvasOperation[]=[];
        const expected=new Map<string,Record<string,unknown>>();
        const fail=(targetId:string,message:string)=>{throw Error(`${targetId}: ${message}`);};
        // The exact dialogue markup is protected too. A new citation is not authority to change any spoken line.
        const literals=(prompt:string)=>[...prompt.matchAll(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu)].map(m=>m[0]);
        for(const edit of input.edits){
            const review=rowsById.get(edit.targetId),live=index.byTarget.get(edit.targetId);
            if(!review?.authorBasis||!live||review.status!=="author_review"||review.authorBasis!==edit.basis)
                throw conflict(edit.targetId,"语义复核证据已变化或当前段仍有阻塞；重新读取 review-context 后再提交");
            const previous=String(live.clip.prompt||"");
            if(edit.prompt===previous)fail(edit.targetId,"正文未修改；不能直接确认过期引用");
            const reviewedCitations=edit.reviewedCitations??[];
            for(const decision of reviewedCitations){
                const evidence=review.citationEvidence!.citations.find(c=>c.token===decision.token);
                const refs=review.citationEvidence!.references.filter(r=>evidence?.current?.referenceIds.includes(r.id));
                const archives=review.archives!;
                const verified=(key:string)=>archives.some(a=>a.storageKey===key&&a.verified&&a.sha256&&a.mimeType?.startsWith("image/"));
                if(!evidence?.original||evidence.original.archiveEvidence!=="recorded"||!evidence.original.archiveKeys.length||!evidence.original.archiveKeys.every(verified)||evidence.current?.slotId!==decision.slotId||!refs.length||!refs.every(r=>r.storageKey&&verified(r.storageKey)))
                    fail(edit.targetId,"缺少已核验新旧图片或唯一当前引用："+decision.token);
            }
            const correction=referencePromptCorrectionPatch(before,live.clip,edit.prompt,reviewedCitations);
            const candidate={...live.clip,...correction,prompt:edit.prompt};
            // A genuine authored correction must survive the same strict H3 writer validation,
            // without clearing unresolved identity state by assignment or renumbering dialogue.
            const compiled=compileReferenceSubmission(before,candidate,{strictAuthoredReferences:true});
            const errors=compiled.issues.filter(i=>i.severity==="error");
            if(errors.length)fail(edit.targetId,errors.map(i=>i.message).join("；"));
            const resolvedPrompt=authoredPromptForWrite(compiled,{projectId:fresh.canvasId,nodeId:live.nodeId,segmentId:live.segmentId});
            if(resolvedPrompt!==edit.prompt)fail(edit.targetId,"请直接按当前正式 Picture/Subject 编号提交实际正文；不自动改写作者复核文本");
            const previousSections=validateH3SixSectionPrompt(previous);
            const sixSection=isSubjectPromptAssembly(source)||previousSections.ok||/^subject_definitions:/m.test(previous);
            if(sixSection){
                const sections=validateH3SixSectionPrompt(resolvedPrompt);
                if(!sections.ok)fail(edit.targetId,sections.error);
            }
            const schedule=formalClipScheduleIssue(source,edit.targetId,resolvedPrompt);
            if(schedule)fail(edit.targetId,schedule.message);
            if(digest(literals(previous))!==digest(literals(resolvedPrompt)))fail(edit.targetId,"CLIP_DIALOGUE_MISMATCH: 语义复核仅修改参考相关描述，不允许更改、重排或删加对白正文标签");
            if(sixSection){
                const speech=writerSpeechIssue(resolvedPrompt,review.dialogue!);
                if(speech)fail(edit.targetId,speech);
            }else{
                // Legacy unstructured prose may have no reliable serialized dialogue tags.
                // Protect every formal literal, including quoted legacy lines, and never add/change tagged speech.
                // If a source line is unavailable in the old body, this scoped review cannot repair dialogue.
                for(const line of review.dialogue!.flatMap(shot=>shot.dialogues).map(line=>line.text.trim()).filter(Boolean)){
                    const count=(text:string)=>text.split(line).length-1;
                    if(!count(previous)||count(previous)!==count(resolvedPrompt))fail(edit.targetId,"CLIP_DIALOGUE_MISMATCH: 旧稿原文对白无法确认或已改动，请单独核对对白再修复引用");
                }
            }
            // Re-evaluate citation ownership with the stored author text (not the dispatch rendering).
            const patch={...referencePromptCorrectionPatch(before,live.clip,resolvedPrompt,reviewedCitations),prompt:resolvedPrompt,
                promptCustom:true,promptSourceHash:currentRecord.draft.director!.sourceHash,
                ...((live.clip.resultStorageKey||live.clip.result)?{inputOutdated:true}:{})};
            const final={...live.clip,...patch};
            const finalIssues=compileReferenceSubmission(before,final,{strictAuthoredReferences:true}).issues.filter(i=>i.severity==="error");
            if(finalIssues.length)fail(edit.targetId,finalIssues.map(i=>i.message).join("；"));
            operations.push({type:"update_h3_segment",nodeId:live.nodeId,segmentId:live.segmentId,patch});
            expected.set(edit.targetId,final);
        }
        const written=db.applyCanvasProjectOperations(fresh.canvasId,fresh.canvasRevision,operations,{operationId,runtimeWrite:true,withinTransaction:true,deferredCommits:commits,strictRevision:true,source:{kind:"system",clientId:"production:reference-author-review",label:"按参考证据批量保存人工正文"}});
        const next=segmentExecutionIndex(written.project.nodes,owner,{targetIds:wanted});
        const verified=[];
        for(const edit of input.edits){
            const old=index.byTarget.get(edit.targetId)!,live=next.byTarget.get(edit.targetId),planned=expected.get(edit.targetId)!;
            // Verify the exact intended patch and no additional Clip fields changed.
            // Avoid object-order comparisons that are not stable across serialization.
            if(!live||live.nodeId!==old.nodeId||live.segmentId!==old.segmentId||digest(live.clip)!==digest(planned))fail(edit.targetId,"批量保存读回内容和批准的正文不一致");
            if(compileReferenceSubmission(written.project,live!.clip,{strictAuthoredReferences:true}).issues.some(i=>i.severity==="error"))fail(edit.targetId,"批量保存引用读回校验失败");
            const livePrompt=String(live!.clip.prompt||"");
            completeAuthorizedPromptWrite(db.db,episodeId,edit.targetId);
            verified.push({targetId:edit.targetId,nodeId:live!.nodeId,segmentId:live!.segmentId,promptHash:digest(livePrompt),inputOutdated:live!.clip.inputOutdated===true});
        }
        const audit=service.referenceAudit(episodeId,[...wanted],false);
        const errors=audit.issues.filter(i=>i.severity==="error");
        if(errors.length)throw Error("引用修复读回仍有错误："+errors.map(i=>i.message).join("；"));
        const saved={ok:true,episodeId,operationId,repaired:verified.length,targets:verified,canvasRevision:written.revision,audit:{summary:audit.summary,issues:audit.issues},mediaSubmitted:false,mediaAuthorized:false};
        db.putOperationReceipt(operationId,scope,requestHash,saved);db.db.exec("COMMIT");
        for(const commit of commits)db.notifyCanvasCommit(commit);
        return saved;
    }catch(error){if(db.db.isTransaction)db.db.exec("ROLLBACK");throw error;}
}

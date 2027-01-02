import { buildEpisodeQualityContinuity, readNextEpisodeQualityBoundary } from "./episode-quality-continuity.js";
import { productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import { createHash } from "node:crypto";
import { compileReferenceSubmission, noDialogue } from "@basketikun/canvas-agent/reference-contract";
import { formalClipScheduleIssue, formalClipSpeechIssue, validateH3SixSectionPrompt, writerQualityWarnings } from "@basketikun/canvas-agent/drama/segment-writer";
import { archivedMediaDigest, selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { recordOf } from "../canvas/h3-run-input.js";
import { stableH3Fingerprint } from "../canvas/h3-cache.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { z } from "zod";
import {directorVisualReviewInput,directorVisualRepairEditInput} from "@basketikun/canvas-agent/drama/director-review-api";
import { visualInspectionReceipt } from "./director-visual-inspection-contract.js";
import { createStores } from "../stores/index.js";
import { FORMAL_CLIP_MAX_SECONDS, sourceClipTiming } from "./clip-timing.js";
import type { EpisodeProductionService } from "./production.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { readEpisodeCheckout } from "./episode-checkout.js";
import { segmentExecutionTargets } from "./segment-execution.js";
import { resolveDirectorReviewSource, readScopedDirectorReview, writeScopedDirectorReview } from "./director-review-source.js";

type Issue = { code: string; severity: "error" | "warning" | "unknown"; message: string };
const visualReceiptSchema=z.object({
    version:z.literal(1),basis:z.string().regex(/^[a-f0-9]{64}$/),
    decision:z.enum(["consistent","needs_repair","uncertain"]),
    note:z.string().trim().min(1).max(2000),reviewedAt:z.string(),operationId:z.string().min(1),
    source:z.literal("human_sample_review"),
}).strict();
export {directorVisualReviewInput};
type VisualReceipt=z.infer<typeof visualReceiptSchema>;
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.filter(row => row && typeof row === "object") : [];

/** Bounded diagnostic for the current formal episode. This is not a visual or
 * semantic verdict and cannot submit, rewrite, approve or invalidate a take. */
export function auditDirectorPrompts(service: EpisodeProductionService, episodeId: string, targetIds?: readonly string[]) {
    return withProjectRead(service.storageDatabase().db,()=>auditDirectorPromptsSnapshot(service,episodeId,targetIds));
}
function auditDirectorPromptsSnapshot(service: EpisodeProductionService, episodeId: string, targetIds?: readonly string[]) {
    const db=service.storageDatabase();
    const production = service.getForRead(episodeId);
    const director = production.draft.director;
    const source = director?.source;
    if (!source) throw new Error("本集没有正式制作稿");
    const canvasId = service.episodeInfo(episodeId).canvasId;
    const stores = createStores(service.storageDatabase());
    const planner = new H3RunPlanner(stores);
    const derived = canvasId ? planner.projectWithDerivedStoryboard(canvasId) : undefined;
    const project = derived?.project;
    const wanted = targetIds ? new Set(targetIds) : undefined;
    const formal = rows(source.segments);
    const numbering = new Map(productionNumbering(source).clips.map(clip=>[clip.segmentId,clip.clipNumber]));
    if (wanted && [...wanted].some(id => !formal.some(row => row.id === id))) throw new Error("找不到本集对应的剧情段");
    const targets = segmentExecutionTargets(project?.nodes, service.ownerIdentity(episodeId), { targetIds: new Set(formal.map(row => String(row.id))) });
    const selected = project ? new Map(planner.selectedOutputStates(project).map(row => [JSON.stringify([row.nodeId,row.segmentId]), row.state])) : new Map<string,string>();
    const digestMemo = new Map<string,string|null>();
    const digest = (key: string) => {
        if (!digestMemo.has(key)) {
            try { digestMemo.set(key, archivedMediaDigest(stores.media.meta(key))); }
            catch { digestMemo.set(key, null); }
        }
        return digestMemo.get(key) ?? null;
    };
    const repairRows=service.storageDatabase().db.prepare("SELECT receipt_json FROM drama_operation_receipts WHERE scope=? ORDER BY created_at DESC, rowid DESC").all(repairEditScope(episodeId)) as Array<{receipt_json:unknown}>;
    const edits=new Map<string,z.infer<typeof repairEditReceipt>[]>();
    for(const row of repairRows){
        try{
            const parsed=repairEditReceipt.safeParse(JSON.parse(String(row.receipt_json))?.receipt);
            if(parsed.success&&(!wanted||wanted.has(parsed.data.targetId))){
                const list=edits.get(parsed.data.targetId)||[];list.push(parsed.data);edits.set(parsed.data.targetId,list);
            }
        }catch{/* Historical corrupt receipts confer no authorization. */}
    }
    const clips = formal.flatMap((row,index) => {
        const targetId = String(row.id);
        if (wanted && !wanted.has(targetId)) return [];
        const target = targets.get(targetId);
        const prompt = String(target?.clip.prompt || "");
        const timing = sourceClipTiming(source, { id: targetId, shotIds: Array.isArray(row.shot_ids) ? row.shot_ids.map(String) : [] });
        const issues: Issue[] = [];
        const add = (code: string,severity: Issue["severity"],message: string) => issues.push({code,severity,message});
        if (!target) add("CLIP_BINDING_MISSING","unknown","本段没有唯一的现行画布执行载体，不能从旧稿或历史视频猜测提示词");
        if (!timing) add("CLIP_TIMING_UNKNOWN","error","正式镜头时长无法核实");
        else if (timing.duration > FORMAL_CLIP_MAX_SECONDS) add("CLIP_DURATION_LIMIT","error",`正式段时长 ${timing.duration} 秒，超过 ${FORMAL_CLIP_MAX_SECONDS} 秒上限`);
        let references: Array<{id:string;ordinal:number;role:string;usage:string;purpose:string[];storageKey:string;sha256:string|null;subjectId?:string;label:string}> = [];
        let referenceCompilationAvailable=false;
        let referenceResolutionComplete=false;
        if (target && project) {
            try {
                const compiled = compileReferenceSubmission(project, target.clip);
                references = compiled.references.filter(ref => ref.mediaType === "image").map(ref => ({
                    id: ref.id, ordinal: ref.ordinal, role: ref.role, usage:ref.usage, purpose: ref.picturePurpose || [], label:ref.label||ref.id,
                    storageKey: ref.storageKey || "", sha256: ref.storageKey ? digest(ref.storageKey) : null,
                    ...(ref.subjectId ? {subjectId:ref.subjectId}:{}),
                }));
                referenceCompilationAvailable=true;
                referenceResolutionComplete=!compiled.issues.some(issue=>issue.severity==="error");
                for (const ref of references) if (!ref.sha256) add("REFERENCE_ARCHIVE_UNKNOWN","unknown",`参考图 ${ref.ordinal} 缺少可核验归档`);
                for (const problem of compiled.issues) add(problem.code,problem.severity,problem.message);
            } catch (error) { add("REFERENCE_COMPILATION_UNAVAILABLE","unknown",String(error)); }
        }
        if (target && !prompt.trim()) add("PROMPT_MISSING","error","现行段提示词为空");
        if (prompt.trim()) {
            const format = validateH3SixSectionPrompt(prompt);
            if (!format.ok) add("PROMPT_SIX_SECTION","warning",format.error);
            const schedule = formalClipScheduleIssue(source,targetId,prompt);
            if (schedule) add(schedule.code,"error",schedule.message);
            const speech = formalClipSpeechIssue(source,targetId,prompt);
            if (speech) add(speech.code,"error",speech.message);
            // Legacy prose remains usable but cannot establish formal shot coverage.
            if (timing && timing.shots.length > 1 && !/^[ \t]*(?:\[Shot\s+\d+\]|Shot\s+\d+\s*[:：])/im.test(noDialogue(prompt))) {
                add("PROMPT_SHOT_COVERAGE_UNKNOWN","warning","多镜段缺少明确逐镜标题，尚不能核验镜内导演描述覆盖");
            }
            if (target && project) for (const warning of writerQualityWarnings(prompt,references.length)) add("PROMPT_DIRECTOR_QUALITY","warning",warning);
        }
        const selectionKey = target?.clip.resultStorageKey ? String(target.clip.resultStorageKey) : "";
        const media = selectionKey ? stores.media.meta(selectionKey) : null;
        const reviewSource=target&&canvasId&&selectionKey?resolveDirectorReviewSource(db,{
            episodeId,projectId:canvasId,targetId,nodeId:target.nodeId,segmentId:target.segmentId,clip:target.clip,
        }):null;
        const log=reviewSource?.log??null;
        const provenance=reviewSource?.provenance??null;
        // Frame samples are requested positions, not proof that every frame or
        // the planned cut survived generation. Never invent a media duration.
        const actualMs = media?.mimeType.startsWith("video/") && Number.isFinite(Number(media.durationMs)) && Number(media.durationMs)>0 ? Number(media.durationMs) : null;
        const sampleTimes = new Set<number>();
        if (actualMs !== null) {
            sampleTimes.add(0);
            let elapsed=0;
            for (const shot of timing?.shots || []) {
                const midpoint=Math.round((elapsed+shot.duration/2)*1000);
                if (midpoint>=0 && midpoint<actualMs) sampleTimes.add(midpoint);
                elapsed += shot.duration;
            }
            sampleTimes.add(Math.max(0,Math.floor(actualMs)-100));
        }
        const outputDigest=media?.mimeType.startsWith("video/")?selectedVideoArchiveDigest(media):null;
        const inputFingerprint = target ? stableH3Fingerprint({targetId,shots:timing?.shots.map(s=>({id:s.id,source:s.sourceShot})),prompt,references}) : null;
        // This is a scoped human observation, distinct from technical or dialogue approval.
        // Bind actual current portrait/reference bytes and exact selected producing receipt.
        const reviewRefs=references.map(ref=>{const media=ref.storageKey?stores.media.meta(ref.storageKey):null;return {...ref,verified:media?.mimeType.startsWith("image/")?selectedVideoArchiveDigest(media):null};});
        // Current intended materials and the selected take's recorded H3 submission
        // are independent evidence. Never substitute current catalog images for the
        // historical digest, or imply the provider actually used every recorded image.
        const submission=recordOf(log?.params.submission);
        const actual=Array.isArray(submission.actualReferences)?submission.actualReferences:null;
        const historicalImages=(actual??(log?.references||[])).map(recordOf)
            .filter(ref=>String(ref.mediaType||ref.type||"").startsWith("image"))
            .map((ref,index)=>{
                const storageKey=typeof ref.storageKey==="string"?ref.storageKey:"";
                const sha256=typeof ref.sha256==="string"&&/^[a-f0-9]{64}$/i.test(ref.sha256)?ref.sha256.toLowerCase():null;
                const media=storageKey?stores.media.meta(storageKey):null;
                const verified=sha256&&media?.mimeType.startsWith("image/")?selectedVideoArchiveDigest(media):null;
                return {id:String(ref.id||"historical-"+index),ordinal:index+1,label:String(ref.label||ref.name||ref.id||""),
                    role:String(ref.role||""),usage:String(ref.usage||""),purpose:Array.isArray(ref.picturePurpose)?ref.picturePurpose.filter((p):p is string=>typeof p==="string"):[],
                    storageKey,sha256,verified:verified===sha256?verified:null,
                    ...(typeof ref.subjectId==="string"?{subjectId:ref.subjectId}:{})};
            });
        const authoredPrompt=typeof submission.authoredPrompt==="string"?submission.authoredPrompt:null;
        const submissionEvidence=log?{
            basis:actual!==null?"recorded_submission" as const:"historical_log" as const,
            authoredPromptComparison:authoredPrompt===null?"unavailable" as const:authoredPrompt===prompt?"same" as const:"different" as const,
            orderedImageComparison:actual===null||!referenceCompilationAvailable||!referenceResolutionComplete||actual.some(ref=>!String(recordOf(ref).mediaType||recordOf(ref).type||""))||historicalImages.some(r=>!r.verified)||reviewRefs.some(r=>!r.verified||r.verified!==r.sha256)
                ?"unavailable" as const
                :JSON.stringify(historicalImages.map(r=>r.verified))===JSON.stringify(reviewRefs.map(r=>r.verified))?"same" as const:"different" as const,
            images:historicalImages,
        }:null;
        const currentReferenceCount=reviewRefs.filter(ref=>ref.verified&&ref.verified===ref.sha256).length;
        const selectionIdentity=target&&provenance?.eligible&&outputDigest?stableH3Fingerprint({
            episodeId,targetId,nodeId:target.nodeId,segmentId:target.segmentId,storageKey:selectionKey,outputDigest,
            logId:log?.id??null,taskId:log?.runtimeTaskId??null,historySelectionId:target.clip.historySelectionId,provenance,
        }):null;
        const ready=selectionIdentity&&inputFingerprint&&actualMs!==null;
        const allCurrentReferencesVerified=referenceCompilationAvailable&&referenceResolutionComplete&&currentReferenceCount>0&&currentReferenceCount===reviewRefs.length;
        const reviewScope={
            level:!ready?"unavailable" as const:allCurrentReferencesVerified?"current_references" as const:"media_only" as const,
            ...(!ready?{reason:(!selectionIdentity?provenance?.reason||"selection_unavailable":actualMs===null?"duration_unavailable":"reference_archive_invalid")}:
                !allCurrentReferencesVerified?{reason:!referenceCompilationAvailable?"reference_compilation_unavailable":!referenceResolutionComplete?"reference_resolution_incomplete":!reviewRefs.length?"no_current_references":"reference_archive_invalid"}:{}),
            historicalInputs:actual!==null?"recorded" as const:log?"legacy" as const:"unavailable" as const,
            verifiedHistoricalReferences:historicalImages.filter(ref=>!!ref.verified).length,verifiedCurrentReferences:currentReferenceCount,
        };
        const repairEvidenceId=ready?stableH3Fingerprint({version:2,selectionIdentity,shots:timing?.shots.map(s=>({id:s.id,source:s.sourceShot})),
            reviewScope,reviewRefs,referenceIssues:issues.filter(issue=>issue.code==="REFERENCE_ARCHIVE_UNKNOWN"||issue.code==="REFERENCE_COMPILATION_UNAVAILABLE"||issue.code.startsWith("reference_")||issue.code.startsWith("source_")),historicalImages,historicalInputBasis:submissionEvidence?.basis,
            takeLineage:reviewSource?.takeLineage??null,historicalAuthoredPromptSha256:authoredPrompt!==null?createHash("sha256").update(authoredPrompt).digest("hex"):null,
            historicalPromptSha256:log?.prompt?createHash("sha256").update(log.prompt).digest("hex"):null,sampleTimesMs:[...sampleTimes].sort((a,b)=>a-b)}):null;
        const reviewBasis=ready?stableH3Fingerprint({version:2,repairEvidenceId,inputFingerprint,submissionEvidence}):null;
        const stored=visualReceiptSchema.safeParse(selectionIdentity?readScopedDirectorReview(db,episodeId,targetId,selectionIdentity,"human",reviewSource?.localLog?.params.directorVisualReview):null);
        const visualReceipt:VisualReceipt|null=stored.success&&stored.data.basis===reviewBasis?stored.data:null;
        const modelObservation=visualInspectionReceipt.safeParse(selectionIdentity?readScopedDirectorReview(db,episodeId,targetId,selectionIdentity,"model",reviewSource?.localLog?.params.directorVisualInspection):null);
        let repairEdit: {operationId:string;reviewBasis:string;note:string}|null=null;
        if(!production.archivedAt&&reviewBasis&&selectionIdentity&&outputDigest&&stored.success&&stored.data.decision==="needs_repair"){
            const candidates=edits.get(targetId)?.filter(edit=>(edit.selectionIdentity?edit.selectionIdentity===selectionIdentity:!!reviewSource?.localLog&&edit.generationLogId===reviewSource.localLog.id)&&edit.storageKey===selectionKey&&edit.sha256===outputDigest
                &&edit.repairEvidenceId===repairEvidenceId&&edit.reviewOperationId===stored.data.operationId&&edit.reviewBasis===stored.data.basis);
            if(candidates?.length){
                const current=readEpisodeCheckout(service,episodeId,[targetId]).clips[0];
                const match=candidates.find(edit=>edit.promptBasis===current?.promptBasis);
                if(match)repairEdit={operationId:match.operationId,reviewBasis:match.reviewBasis,note:stored.data.note};
            }
        }
        return [{targetId,clipNumber:numbering.get(targetId)??index+1,nodeId:target?.nodeId||null,segmentId:target?.segmentId||null,
            duration:timing?.duration??null,shotIds:timing?.shots.map(shot=>shot.id)??[],promptSha256:prompt ? createHash("sha256").update(prompt).digest("hex"):null,
            inputFingerprint, references, issues, technicalStatus:issues.some(issue=>issue.severity==="error")?"blocked":issues.length?"needs_review":"no_static_findings",
            semanticReview:"not_reviewed" as const,visualReview:visualReceipt?.decision??"not_reviewed" as const,visualReceipt,repairEdit,modelObservation:modelObservation.success&&modelObservation.data.basis===reviewBasis?modelObservation.data:null,reviewBasis,reviewScope,repairEvidenceId,reviewReferences:reviewRefs,
            selectedVideo:selectionKey&&target?{storageKey:selectionKey,sha256:outputDigest,state:selected.get(JSON.stringify([target.nodeId,target.segmentId]))||"unknown",
                durationMs:actualMs,sampleTimesMs:[...sampleTimes].sort((a,b)=>a-b),generationLogId:log?.id??null,selectedGenerationLogId:reviewSource?.selectedGenerationLogId??null,submissionEvidence,provenance,takeLineage:reviewSource?.takeLineage??null,reviewSelectionId:selectionIdentity,
                submitted:log?{model:log.model??null,workflow:log.workflow??null,taskId:log.runtimeTaskId??null,
                    promptSha256:log.prompt?createHash("sha256").update(log.prompt).digest("hex"):null}:null}:null}];
    });
    clips.sort((a,b)=>a.clipNumber-b.clipNumber);
    return {episodeId,productionRevision:production.revision,canvasRevision:project?.revision??null,sourceHash:director.sourceHash,
        mediaSubmitted:false as const,semanticVerified:false as const,clips,
        continuity:buildEpisodeQualityContinuity(director,clips),
        nextEpisodeContinuity: wanted ? null : readNextEpisodeQualityBoundary(service,episodeId,director,clips)};
}


/** Store an explicit reviewed observation on the exact selected archived video.
 * The transaction rechecks the Clip and bytes; a changed input or selected take
 * cannot inherit the observation. No production/generation state is changed. */
export function saveDirectorVisualReview(service:EpisodeProductionService,episodeId:string,raw:unknown){
    const input=directorVisualReviewInput.parse(raw),db=service.storageDatabase();
    if(db.db.isTransaction)throw new Error("视觉审核需要独立事务");
    db.db.exec("BEGIN IMMEDIATE");
    try{
        const scope="director-visual-review:"+episodeId;
        const operationId="director-visual-review:"+stableH3Fingerprint([episodeId,input.operationId]);
        const requestHash=stableH3Fingerprint(input);
        const priorHash=db.getOperationReceiptHash(operationId,scope);
        if(priorHash){
            if(priorHash!==requestHash)throw Object.assign(new Error("审核操作 ID 已用于其他内容"),{code:"IDEMPOTENCY_CONFLICT"});
            const previous=visualReceiptSchema.parse(db.getOperationReceipt(operationId,scope,requestHash)?.receipt);
            db.db.exec("COMMIT");
            return {receipt:previous,replayed:true,mediaSubmitted:false as const};
        }
        const report=auditDirectorPrompts(service,episodeId,[input.targetId]);
        const clip=report.clips[0];
        if(!clip?.reviewBasis||clip.reviewBasis!==input.basis||!clip.selectedVideo?.reviewSelectionId)
            throw Object.assign(new Error("所选视频或分镜参考已变化，请重新核对"),{code:"DIRECTOR_REVIEW_CHANGED"});
        if(input.decision==="consistent"&&clip.reviewScope.level!=="current_references")
            throw new Error("仅有画面样本，缺少当前参考图，不能确认人物或资产一致性");
        const receipt:VisualReceipt={version:1,basis:input.basis,decision:input.decision,note:input.note,
            operationId:input.operationId,reviewedAt:new Date().toISOString(),source:"human_sample_review"};
        writeScopedDirectorReview(db,episodeId,input.targetId,clip.selectedVideo.reviewSelectionId,"human",receipt);
        db.putOperationReceipt(operationId,scope,requestHash,{receipt});
        db.db.exec("COMMIT");
        return {receipt,replayed:false,mediaSubmitted:false as const};
    }catch(error){if(db.db.isTransaction)db.db.exec("ROLLBACK");throw error;}
}


/** Reuse the existing selected-segment scheduler's last synchronous admission
 * guard. The review is never an authorization to generate, nor an automatic
 * repair instruction. The user must explicitly request that exact target. */
export function prepareDirectorVisualRepair(service:EpisodeProductionService,dramaId:string,episodeId:string,targetId:string,basis:string){
    const db=service.storageDatabase();
    const verify=()=>{
        const owner=db.getDramaEpisode(episodeId);
        const report=auditDirectorPrompts(service,episodeId,[targetId]);
        const clip=report.clips[0];
        if(owner?.dramaId!==dramaId||service.getForRead(episodeId).archivedAt||!clip||clip.reviewBasis!==basis||clip.visualReceipt?.decision!=="needs_repair")
            throw Object.assign(new Error("视觉返修依据或当前选片已变化，请重新核对"),{code:"DIRECTOR_REVIEW_CHANGED"});
        return clip;
    };
    return ()=>{verify();};
}

/** Bound, generation-free repair authoring. Persist the new editable input and
 * its relationship with the reviewed original take in the same transaction. */
const repairEditReceipt=z.object({targetId:z.string(),reviewBasis:z.string(),promptBasis:z.string(),generationLogId:z.string().nullable(),selectionIdentity:z.string().optional(),repairEvidenceId:z.string().optional(),storageKey:z.string(),sha256:z.string(),reviewOperationId:z.string(),revision:z.number(),operationId:z.string()}).strict();
const repairEditScope=(episodeId:string)=>"director-visual-repair-edit:"+episodeId;
const repairEditKey=(episodeId:string,operationId:string)=>"director-visual-repair-edit:"+stableH3Fingerprint([episodeId,operationId]);
function readRepairEdit(service:EpisodeProductionService,episodeId:string,operationId:string){
    const db=service.storageDatabase(),scope=repairEditScope(episodeId),key=repairEditKey(episodeId,operationId);
    const hash=db.getOperationReceiptHash(key,scope);
    const stored=hash?repairEditReceipt.safeParse(db.getOperationReceipt(key,scope,hash)?.receipt):null;
    return stored?.success?{hash,receipt:stored.data}:undefined;
}
const changedReview=()=>Object.assign(new Error("视觉返修依据、选片或输入已变化，请重新核对"),{code:"DIRECTOR_REVIEW_CHANGED"});
export async function saveDirectorVisualRepairEdit(service:EpisodeProductionService,episodeId:string,raw:unknown){
    const input=directorVisualRepairEditInput.parse(raw),db=service.storageDatabase(),requestHash=stableH3Fingerprint(input);
    const prior=readRepairEdit(service,episodeId,input.operationId);
    if(prior){if(prior.hash!==requestHash)throw Object.assign(new Error("返修操作 ID 已用于其他内容"),{code:"IDEMPOTENCY_CONFLICT"});return {receipt:prior.receipt,replayed:true,mediaSubmitted:false};}
    const {report,initial}=withProjectRead(db.db,()=>({report:auditDirectorPrompts(service,episodeId,[input.targetId]).clips[0],initial:readEpisodeCheckout(service,episodeId,[input.targetId])}));
    const old=report?.selectedVideo;
    if(!report||report.reviewBasis!==input.basis||report.visualReceipt?.decision!=="needs_repair"||!old?.reviewSelectionId||!old.sha256)throw changedReview();
    if(report.promptSha256===createHash("sha256").update(input.prompt).digest("hex"))throw new Error("返修正文没有修改");
    const clip=initial.clips[0];
    if(!clip?.promptBasis||!clip.nodeId||!clip.segmentId||clip.bindingStatus!=="resolved")throw changedReview();
    const productionOp=repairEditKey(episodeId,input.operationId);
    const result=await service.edit(episodeId,{operationId:productionOp,editOnly:true,expectedRevision:initial.revision,
        workspaceClipBases:[{targetId:input.targetId,nodeId:clip.nodeId,segmentId:clip.segmentId,basis:clip.promptBasis}],
        ops:[{type:"set_director_clip_prompt",nodeId:clip.nodeId,segmentId:clip.segmentId,expectedPromptBasis:clip.promptBasis,prompt:input.prompt,
            allowDirectClipEdit:true,confirmed:true,reason:"Apply exact reviewed visual repair prompt"}]},
        undefined,false,(record)=>{
            const latest=auditDirectorPrompts(service,episodeId,[input.targetId]).clips[0],selected=latest?.selectedVideo;
            const review=visualReceiptSchema.safeParse(readScopedDirectorReview(db,episodeId,input.targetId,old.reviewSelectionId!,"human"));
            if(!latest?.reviewBasis||latest.repairEvidenceId!==report.repairEvidenceId||!selected||selected.reviewSelectionId!==old.reviewSelectionId||selected.generationLogId!==old.generationLogId||selected.storageKey!==old.storageKey||selected.sha256!==old.sha256
                ||!review.success||review.data.operationId!==report.visualReceipt!.operationId||review.data.decision!=="needs_repair"||review.data.basis!==input.basis)
                throw changedReview();
            const after=readEpisodeCheckout(service,episodeId,[input.targetId]).clips[0];
            if(!after?.promptBasis||after.promptBasis===clip.promptBasis||after.nodeId!==clip.nodeId||after.segmentId!==clip.segmentId)throw changedReview();
            const written={targetId:input.targetId,reviewBasis:input.basis,promptBasis:after.promptBasis,generationLogId:old.generationLogId,selectionIdentity:old.reviewSelectionId!,repairEvidenceId:report.repairEvidenceId!,storageKey:old.storageKey,sha256:old.sha256!,
                reviewOperationId:review.data.operationId,revision:record.revision,operationId:input.operationId};
            db.putOperationReceipt(productionOp,repairEditScope(episodeId),requestHash,{receipt:written});
        });
    const saved=readRepairEdit(service,episodeId,input.operationId);
    if(!saved||saved.hash!==requestHash)throw new Error("无法核对返修正文保存回执");
    return {receipt:saved.receipt,replayed:!!result.replayed,mediaSubmitted:false};
}
export function prepareEditedVisualRepair(service:EpisodeProductionService,dramaId:string,episodeId:string,targetId:string,basis:string,editOperationId:string){
    const db=service.storageDatabase();
    return ()=>{
        const saved=readRepairEdit(service,episodeId,editOperationId)?.receipt;
        if(!saved||saved.targetId!==targetId||saved.reviewBasis!==basis||db.getDramaEpisode(episodeId)?.dramaId!==dramaId||service.getForRead(episodeId).archivedAt)throw changedReview();
        const current=readEpisodeCheckout(service,episodeId,[targetId]).clips[0];
        const report=auditDirectorPrompts(service,episodeId,[targetId]).clips[0],selected=report?.selectedVideo;
        const selectionIdentity=selected?.reviewSelectionId;
        // Older repair records can only refer to the exact previously local selection.
        const legacy=saved.generationLogId&&selected?.provenance?.state!=="inherited_verified"?db.getGenerationLog(saved.generationLogId)?.params.directorVisualReview:undefined;
        const review=visualReceiptSchema.safeParse(selectionIdentity?readScopedDirectorReview(db,episodeId,targetId,selectionIdentity,"human",legacy):null);
        if(!report?.reviewBasis||saved.repairEvidenceId!==report.repairEvidenceId||!selectionIdentity||saved.selectionIdentity&&saved.selectionIdentity!==selectionIdentity||current?.promptBasis!==saved.promptBasis||selected?.generationLogId!==saved.generationLogId||selected?.storageKey!==saved.storageKey||selected?.sha256!==saved.sha256
            ||!review.success||review.data.operationId!==saved.reviewOperationId||review.data.basis!==basis||review.data.decision!=="needs_repair")throw changedReview();
    };
}


/** Fetch only the reviewed target's editable prompt, rejecting stale review before authoring. */
export function readDirectorVisualRepairDraft(service:EpisodeProductionService,episodeId:string,targetId:string,basis:string){
    return withProjectRead(service.storageDatabase().db,()=>{
        const owner=service.storageDatabase().getDramaEpisode(episodeId)?.dramaId;
        if(!owner)throw changedReview();
        prepareDirectorVisualRepair(service,owner,episodeId,targetId,basis)();
        const clip=readEpisodeCheckout(service,episodeId,[targetId]).clips[0];
        if(!clip?.promptBasis||clip.bindingStatus!=="resolved"||typeof clip.prompt!=="string")throw changedReview();
        return {targetId,basis,prompt:clip.prompt,mediaSubmitted:false as const};
    });
}

import {z} from "zod";
import {type FolderProject,readFolderProject,folderSavedVideoModel,folderSavedVideoSize,folderClipArchived} from "./folder-project.js";
import {folderIdSchema} from "./folder-id.js";
import {folderClipInput,folderExecutionHash,folderTailBasisMatches,readFolderHistory} from "./folder-execution.js";
import {resolveFolderReferences,type FolderClipReferences} from "./folder-references.js";
import {folderSelectionVersion} from "./folder-transactions.js";
import {folderContinuity} from "./folder-continuity.js";

const id=folderIdSchema;
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const takeId=z.string().uuid();
const locator=z.object({episodeId:id,clipId:id}).strict();
const model=z.string().min(1);
const size=z.string().regex(/^[1-9]\d*x[1-9]\d*$/);
export const folderProductionPlanRequestSchema=z.object({
    targets:z.array(locator).min(1).max(10000).optional(),
    episodeIds:z.array(id).min(1).max(1000).optional(),
    model:model.optional(),defaultModel:model.optional(),size:size.optional(),skipCurrentSelected:z.boolean().optional()
}).strict().refine(r=>!!r.targets!==!!r.episodeIds,"Provide explicit targets or stable episode IDs, not both");
export type FolderProductionPlanRequest=z.infer<typeof folderProductionPlanRequestSchema>;
const plannedPredecessor=locator.extend({mode:z.literal("planned"),creativeInputHash:sha}).strict();
const selectedPredecessor=locator.extend({mode:z.literal("selected"),creativeInputHash:sha,selectionVersion:sha,takeId,sha256:sha,inputHash:sha}).strict();
const predecessor=z.discriminatedUnion("mode",[plannedPredecessor,selectedPredecessor]);
const selectedEvidence=z.object({takeId,sha256:sha,inputHash:sha}).strict();
const targetSchema=locator.extend({
    model,useSavedModel:z.literal(true).optional(),size:size.optional(),creativeInputHash:sha,selectionVersion:sha,disposition:z.enum(["generate","skip","blocked"]),reason:z.string().optional(),
    predecessor:predecessor.optional(),selectedEvidence:selectedEvidence.optional()
}).strict();
const frozenRequest=z.object({targets:z.array(locator).min(1).max(10000),model:model.optional(),defaultModel:model.optional(),size:size.optional(),skipCurrentSelected:z.boolean()}).strict();
export const folderProductionPlanSchema=z.object({
    version:z.literal(1),kind:z.literal("folder-production-plan"),id:sha,projectId:id,
    request:frozenRequest,targets:z.array(targetSchema).min(1).max(10000),mediaSubmitted:z.literal(false)
}).strict();
export type FolderProductionTarget=z.infer<typeof targetSchema>;
export type FolderProductionPlan=z.infer<typeof folderProductionPlanSchema>;
const key=(x:{episodeId:string,clipId:string})=>x.episodeId+"/"+x.clipId;

type Evidence={takeId:string;sha256:string;inputHash:string;model:string;size?:string};
function currentEvidence(project:FolderProject,episodeId:string,clipId:string,creativeInputHash:string,resolved:readonly FolderClipReferences[]):Evidence|undefined{
    const selected=project.episodes[episodeId].selections[clipId];
    if(!selected?.takeId||!selected.sha256||project.inputHashes[selected.file]!==selected.sha256)return;
    const history=readFolderHistory(project,episodeId,clipId);
    const take=history.takes.find(t=>t.id===selected.takeId&&t.source==="execution"&&t.file===selected.file&&t.sha256===selected.sha256);
    const attempt=take&&history.attempts.find(a=>a.id===take.attemptId&&a.inputHash===take.inputHash);
    if(!take||!attempt||folderExecutionHash(attempt.input.clip)!==creativeInputHash)return;
    const expected=[...attempt.input.clip.references.map(r=>r.sha256),...(attempt.input.tailFrame?[attempt.input.tailFrame.artifactSha256]:[])];
    if(folderExecutionHash(expected)!==folderExecutionHash(take.actualReferences?.map(r=>r.sha256)))return;
    if(attempt.input.tailFrame&&(take.actualReferences?.at(-1)?.slot!=="first_frame"||take.actualReferences.slice(0,-1).some(r=>r.slot==="first_frame")))return;
    if(!attempt.input.tailFrame&&take.actualReferences?.some(r=>r.slot==="first_frame"))return;
    if(!folderTailBasisMatches(project,attempt.input,resolved))return;
    // This is a portable receipt, not live engine authentication. Backend
    // must independently validate it before skipping or binding an external
    // predecessor; absence never means it is safe to silently submit.
    return {takeId:take.id,sha256:take.sha256,inputHash:attempt.inputHash,model:attempt.input.model,...(attempt.input.size?{size:attempt.input.size}:{})};
}
export function buildFolderProductionPlan(project:FolderProject,input:FolderProductionPlanRequest):FolderProductionPlan{
    const request=folderProductionPlanRequestSchema.parse(input);
    const all=project.project.episodes.flatMap(episodeId=>{
        const ep=project.episodes[episodeId];
        return ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.map(clip=>({episodeId,clipId:clip.id})));
    });
    const allKeys=new Set(all.map(key));
    if(request.episodeIds){
        if(new Set(request.episodeIds).size!==request.episodeIds.length||request.episodeIds.some(id=>!project.project.episodes.includes(id)))throw Error("Unknown or duplicate stable episode ID in production plan");
    }
    const requested=request.targets??all.filter(t=>request.episodeIds!.includes(t.episodeId)&&!folderClipArchived(project,t.episodeId,t.clipId));
    const requestedKeys=new Set(requested.map(key));
    if(!requested.length||requestedKeys.size!==requested.length||requested.some(t=>!allKeys.has(key(t))))throw Error("Unknown, empty or duplicate explicit production target");
    const ordered=all.filter(t=>requestedKeys.has(key(t)));
    if(ordered.length>10000)throw Error("Production plan target limit exceeded");
    const resolved=resolveFolderReferences(project),refByKey=new Map(resolved.map(r=>[key(r),[r]]));
    const creative=new Map<string,string>(),evidence=new Map<string,Evidence|undefined>();
    const creativeHash=(target:{episodeId:string,clipId:string})=>{
        const id=key(target),old=creative.get(id);
        if(old)return old;
        const hash=folderExecutionHash(folderClipInput(project,target.episodeId,target.clipId,refByKey.get(id)??[]));
        creative.set(id,hash);return hash;
    };
    const evidenceFor=(target:{episodeId:string,clipId:string})=>{
        const id=key(target);
        if(!evidence.has(id))evidence.set(id,currentEvidence(project,target.episodeId,target.clipId,creativeHash(target),resolved));
        return evidence.get(id);
    };
    const continuity=new Map([...new Set(ordered.map(t=>t.episodeId))].map(episodeId=>[episodeId,folderContinuity(project,episodeId)]));
    const byKey=new Map<string,FolderProductionTarget>(),targets:FolderProductionTarget[]=[];
    for(const locator of ordered){
        const effectiveModel=request.model??folderSavedVideoModel(project,locator.episodeId,locator.clipId)??request.defaultModel;
        if(!effectiveModel)throw Error("No saved video model or default: "+key(locator));
        const effectiveSize=request.size??folderSavedVideoSize(project,locator.episodeId,locator.clipId);
        const modelChoice={model:effectiveModel,...(!request.model?{useSavedModel:true as const}:{})};
        const ep=project.episodes[locator.episodeId],report=continuity.get(locator.episodeId)!;
        const incoming=report.rows.find(r=>r.to===locator.clipId);
        const rawIncoming=(ep.boundaries??[]).filter(b=>b.to===locator.clipId);
        let targetCreative:string|undefined;
        const selectionVersion=folderSelectionVersion(project,locator.episodeId,locator.clipId);
        try{
        if(ep.archivedAt)throw Error("分集已归档，只读；请先取消归档："+ep.id);
        if(folderClipArchived(project,locator.episodeId,locator.clipId))throw Error("段已归档，只读；请先取消归档："+locator.clipId);
        if(incoming?.status==="conflict"||rawIncoming.length>1||rawIncoming.some(b=>b.from!==incoming?.from)||report.orphaned.some(d=>d.targetId===locator.clipId))throw Error("Conflicting or non-adjacent continuity boundary: "+key(locator));
        if(rawIncoming.some(b=>b.motionContext||b.videoContinuation))throw Error("Unsupported motion/video continuation: "+key(locator));
        targetCreative=creativeHash(locator);
        let dependency:FolderProductionTarget["predecessor"];
        if(rawIncoming[0]?.tailFrame){
            if(incoming?.decision?.tailFrame!==true||incoming.findings.length)throw Error("Unreviewed tail-frame boundary: "+key(locator));
            const pred={episodeId:locator.episodeId,clipId:rawIncoming[0].from},parent=byKey.get(key(pred));
            if(requestedKeys.has(key(pred))&&!parent)throw Error("Invalid forward/cyclic planned dependency");
            const predCreative=creativeHash(pred);
            if(parent?.disposition==="blocked")throw Error("Planned tail predecessor is blocked: "+key(pred));
            if(parent?.disposition==="generate"){
                dependency={...pred,mode:"planned",creativeInputHash:parent.creativeInputHash};
            }else{
                const verified=evidenceFor(pred);
                if(!verified)throw Error("Tail predecessor is outside generation scope and lacks current selected execution evidence: "+key(pred));
                const {takeId,sha256,inputHash}=verified;
                dependency={...pred,mode:"selected",creativeInputHash:predCreative,selectionVersion:folderSelectionVersion(project,pred.episodeId,pred.clipId),takeId,sha256,inputHash};
            }
        }
        const available=request.skipCurrentSelected&&dependency?.mode!=="planned"?evidenceFor(locator):undefined;
        const skip=available&&available.model===effectiveModel&&available.size===effectiveSize;
        const row:FolderProductionTarget={...locator,...modelChoice,...(effectiveSize?{size:effectiveSize}:{}),creativeInputHash:targetCreative,selectionVersion,
            disposition:skip?"skip":"generate",...(dependency?{predecessor:dependency}:{}),
            ...(skip&&available?{selectedEvidence:{takeId:available.takeId,sha256:available.sha256,inputHash:available.inputHash}}:{})};
        targets.push(row);byKey.set(key(locator),row);
        }catch(error){
            const reason=error instanceof Error?error.message:String(error);
            // A blocked target is durable scope, not a runnable plan. Hash
            // the explicit formal source/selection as a diagnostic basis if
            // the actual compiler input cannot be resolved.
            const row:FolderProductionTarget={...locator,...modelChoice,...(effectiveSize?{size:effectiveSize}:{}),
                creativeInputHash:targetCreative??folderExecutionHash(["unavailable",locator,ep.prompts[locator.clipId],rawIncoming,reason]),
                selectionVersion,disposition:"blocked",reason};
            targets.push(row);byKey.set(key(locator),row);
        }
    }
    const normalized={targets:ordered,...(request.model?{model:request.model}:{defaultModel:request.defaultModel}),...(request.size?{size:request.size}:{}),skipCurrentSelected:request.skipCurrentSelected===true};
    const data={version:1 as const,kind:"folder-production-plan" as const,projectId:project.project.id,request:normalized,targets,mediaSubmitted:false as const};
    return {...data,id:folderExecutionHash(data)};
}
export function previewFolderProductionPlan(root:string,request:FolderProductionPlanRequest):FolderProductionPlan{
    return buildFolderProductionPlan(readFolderProject(root),request);
}
export function verifyFolderProductionPlan(input:unknown):FolderProductionPlan{
    const plan=folderProductionPlanSchema.parse(input),{id,...payload}=plan;
    if(folderExecutionHash(payload)!==id)throw Error("Production plan digest mismatch");
    const seen=new Map<string,FolderProductionTarget>();
    if(plan.request.targets.length!==plan.targets.length)throw Error("Production target scope mismatch");
    for(const [index,target] of plan.targets.entries()){
        if(key(plan.request.targets[index])!==key(target)||seen.has(key(target))||(plan.request.model?target.model!==plan.request.model||!!target.useSavedModel:!target.useSavedModel)||(plan.request.size!==undefined&&target.size!==plan.request.size)||
            (target.disposition==="skip")!==!!target.selectedEvidence||target.disposition==="skip"&&!plan.request.skipCurrentSelected||
            (target.disposition==="blocked")!==!!target.reason||target.disposition==="blocked"&&!!target.predecessor)
            throw Error("Production target scope/disposition mismatch");
        const pred=target.predecessor;
        if(pred){
            if(pred.episodeId!==target.episodeId||pred.clipId===target.clipId)throw Error("Invalid production dependency identity");
            if(pred.mode==="planned"){
                const parent=seen.get(key(pred));
                if(!parent||parent.disposition!=="generate"||parent.creativeInputHash!==pred.creativeInputHash||target.disposition==="skip")throw Error("Invalid planned predecessor");
            }
        }
        seen.set(key(target),target);
    }
    return plan;
}
export function verifyFolderProductionPlanCurrent(project:FolderProject,input:unknown):FolderProductionPlan{
    const plan=verifyFolderProductionPlan(input);
    if(project.project.id!==plan.projectId||buildFolderProductionPlan(project,plan.request).id!==plan.id)throw Error("Production plan current basis changed; preview again");
    return plan;
}

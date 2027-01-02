import fs from "node:fs";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Stores} from "../stores/types.js";
import {readFolderProject,type FolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {folderClipInput,folderExecutionHash,readFolderHistory} from "@basketikun/canvas-agent/drama/folder-execution";
import {folderSelectionVersion,withFolderLock} from "@basketikun/canvas-agent/drama/folder-transactions";
import {buildFolderProductionPlan,folderProductionPlanRequestSchema,folderProductionPlanSchema,verifyFolderProductionPlan,verifyFolderProductionPlanCurrent,type FolderProductionPlanRequest} from "@basketikun/canvas-agent/drama/folder-production-plan";
import {holdEngineBatchQueue} from "../canvas/engine-batch-lease.js";
import {folderBatchKey,type FolderBatchEntry} from "./folder-batch-journal.js";
import type {FolderExecutionService} from "./folder-execution-service.js";

const sha=z.string().regex(/^[a-f0-9]{64}$/);
const queueProof=z.object({id:z.string().regex(/^v1:[a-f0-9]{64}$/),routeHash:sha,channelId:z.string().min(1)}).strict();
const fixedPin=z.object({localQueue:queueProof.optional(),workflowRevision:z.string().regex(/^v1:[a-f0-9]{64}$/),routeHash:sha,advisories:z.array(z.object({code:z.string(),message:z.string()}).strict()).optional()}).strict();
const blockedPin=z.object({blocked:z.string().min(1)}).strict();
export const folderProductionPreviewInput=folderProductionPlanRequestSchema;
const reviewedBody=z.object({version:z.literal(1),reviewId:z.string().uuid(),scope:sha,plan:folderProductionPlanSchema,pins:z.array(z.union([fixedPin,blockedPin,z.null()]))}).strict();
export const folderProductionStartInput=reviewedBody.extend({planId:sha}).strict();
export const folderProductionControlInput=z.object({planId:sha,action:z.enum(["pause","resume","cancel"])}).strict();
export type ReviewedFolderProductionPlan=z.infer<typeof folderProductionStartInput>;
type RowState="pending"|"waiting-tailframe"|"submitting"|"running"|"capturing"|"completed"|"skipped"|"blocked"|"failed"|"reconciling"|"cancelled";
type RunState="running"|"paused"|"cancelled"|"finished";
type StoredRun=NonNullable<ReturnType<Stores["tasks"]["folderProductionRun"]>>;
type StoredTarget=StoredRun["targets"][number];
export type FolderProductionExecutor=Pick<FolderExecutionService,"scope"|"previewFrozen"|"preview"|"run"|"history"|"settleCaptureIntents"|"reclaim"|"verifySelectedForProduction">&Partial<Pick<FolderExecutionService,"defaultModel"|"registerProductionBatch"|"productionQueueCapacity">>;
const terminal=new Set(["completed","skipped","blocked","failed","cancelled"]);
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const locator=(t:{episodeId:string;clipId:string})=>t.episodeId+"/"+t.clipId;
// Deterministic UUID, tied to this immutable reviewed run and target identity.
const attemptOf=(planId:string,target:{episodeId:string;clipId:string})=>{
    const h=folderExecutionHash([planId,locator(target)]);
    return h.slice(0,8)+"-"+h.slice(8,12)+"-5"+h.slice(13,16)+"-8"+h.slice(17,20)+"-"+h.slice(20,32);
};
const taskOf=(scope:string,attemptId:string)=>"folder-video-"+folderExecutionHash([scope,attemptId]);
const choice=(t:{episodeId:string;clipId:string;model:string;useSavedModel?:true;size?:string})=>({episodeId:t.episodeId,clipId:t.clipId,model:t.model,...(t.useSavedModel?{useSavedModel:true as const}:{}),...(t.size?{size:t.size}:{})});
function verify(raw:unknown){
    const reviewed=folderProductionStartInput.parse(raw),{planId,...body}=reviewed;
    verifyFolderProductionPlan(body.plan);
    if(folderExecutionHash(body)!==planId||body.pins.length!==body.plan.targets.length||body.plan.targets.some((t,i)=>(t.disposition==="blocked")!==(body.pins[i]===null)))throw Error("Reviewed production plan digest or workflow pins mismatch");
    return reviewed;
}
export class FolderProductionOrchestrator {
    private busy=false;
    private stopping=false;
    private queueHolds=new Map<string,Awaited<ReturnType<typeof holdEngineBatchQueue>>>();
    private async releaseQueue(id:string){const hold=this.queueHolds.get(id);this.queueHolds.delete(id);await hold?.release();}
    private batchBindings=new Map<string,{checkedAt:number;entries:Map<string,FolderBatchEntry>}>();
    private async ensureBatch(p:FolderProject,reviewed:ReviewedFolderProductionPlan){
        if(!this.execution.registerProductionBatch)return;
        const old=this.batchBindings.get(reviewed.planId);
        if(old&&(old.entries.size>0&&[...old.entries.values()].every(r=>r.registered)||Date.now()-old.checkedAt<30000)){
            if(!this.queueHolds.has(reviewed.planId)){
                const hold=await holdEngineBatchQueue([...old.entries.values()].filter(e=>e.registered));
                if(this.stopping||!hold.protectedIds.size)await hold.release();else this.queueHolds.set(reviewed.planId,hold);
            }
            return;
        }
        try{
            const entries=await this.execution.registerProductionBatch(p,reviewed.planId,reviewed.plan.targets.filter((t,i)=>t.disposition==="generate"&&reviewed.pins[i]&&!Object.hasOwn(reviewed.pins[i]!,"blocked")));
            this.batchBindings.set(reviewed.planId,{checkedAt:Date.now(),entries});
            await this.releaseQueue(reviewed.planId);
            const hold=await holdEngineBatchQueue([...entries.values()].filter(e=>e.registered));
            if(this.stopping||!hold.protectedIds.size)await hold.release();else this.queueHolds.set(reviewed.planId,hold);
        }catch{/* Observability does not grant or deny generation. */}
    }

    constructor(private readonly stores:Stores,private readonly execution:FolderProductionExecutor){}
    private assertNoUnresolvedAttempt(project:FolderProject,target:{episodeId:string;clipId:string},ownAttempt?:string,ownPlanId?:string){
        const history=this.execution.history(project,target.episodeId,target.clipId);
        const unresolved=history.attempts.find(a=>a.id!==ownAttempt&&
            (a.pending||["queued","running","awaiting_confirmation","registered","admitted_missing"].includes(a.status)||
                a.status==="relocated"&&!history.takes.some(t=>t.attemptId===a.id)||
                a.capture&&["pending","blocked"].includes(a.capture.state)&&a.status==="succeeded"));
        if(unresolved)throw Error("Original Clip attempt remains unresolved: "+unresolved.id+" ("+unresolved.status+")");
        for(const id of this.stores.tasks.listFolderProductionRuns(this.execution.scope(project))){
            if(id===ownPlanId)continue;
            const run=this.stores.tasks.folderProductionRun(id);if(!run)continue;
            const plan=verify(run.plan),index=plan.plan.targets.findIndex(t=>locator(t)===locator(target));
            if(index<0)continue;
            const row=run.targets[index];
            if(row.attemptId===ownAttempt)continue;
            if(["pending","waiting-tailframe","submitting","running","capturing","reconciling"].includes(row.state)&&
                !history.attempts.some(a=>a.id===row.attemptId))
                throw Error("Original production reservation remains unresolved: "+row.attemptId+" ("+row.state+")");
        }
    }
    async preview(project:FolderProject,request:FolderProductionPlanRequest){
        const p=readFolderProject(project.root);
        if(p.project.id!==project.project.id)throw Error("Project identity changed");
        const plan=buildFolderProductionPlan(p,request.model?request:{...request,defaultModel:this.execution.defaultModel?.()??request.defaultModel});
        const pins:ReviewedFolderProductionPlan["pins"]=[];
        for(const target of plan.targets){
            if(target.disposition==="blocked"){pins.push(null);continue;}
            try{this.assertNoUnresolvedAttempt(p,target);const live=await this.execution.previewFrozen(p,choice(target));
            if(folderExecutionHash(live.input.clip)!==target.creativeInputHash||live.selectionVersion!==target.selectionVersion)
                throw Error("Production target changed during preview: "+locator(target));
            const pin=fixedPin.parse({workflowRevision:live.input.workflowRevision,routeHash:live.input.routeHash,...(live.localQueue?{localQueue:live.localQueue}:{}),...(live.ruleAudit?.length?{advisories:live.ruleAudit.filter(f=>f.severity!=="error").map(({code,message})=>({code,message}))}:{})});
            if(target.disposition==="skip")this.execution.verifySelectedForProduction(p,choice(target),pin);
            pins.push(pin);
            }catch(error){pins.push({blocked:errorText(error)});}
        }
        const body={version:1 as const,reviewId:randomUUID(),scope:this.execution.scope(p),plan,pins};
        return {...body,planId:folderExecutionHash(body)};
    }
    async start(project:FolderProject,raw:unknown){
        const reviewed=verify(raw),p=readFolderProject(project.root);
        if(reviewed.scope!==this.execution.scope(p)||reviewed.plan.projectId!==p.project.id||project.project.id!==p.project.id)throw Error("Production plan belongs to another folder");
        const existing=this.stores.tasks.folderProductionRun(reviewed.planId);
        if(existing)return this.status(p,reviewed.planId);
        verifyFolderProductionPlanCurrent(p,reviewed.plan);
        // Ensure reviewed route still exactly matches live descriptor before
        // storing a plan that can submit while the client is disconnected.
        const blocked=new Map<number,string>();
        for(const [i,target] of reviewed.plan.targets.entries()){
            const pin=reviewed.pins[i];
            if(!pin||"blocked" in pin)continue;
            try{this.assertNoUnresolvedAttempt(p,target);}catch(error){blocked.set(i,errorText(error));continue;}
            const current=await this.execution.previewFrozen(p,choice(target));
            if(current.input.workflowRevision!==pin.workflowRevision||current.input.routeHash!==pin.routeHash||pin.localQueue&&current.localQueue?.id!==pin.localQueue.id)throw Error("Reviewed production workflow changed: "+locator(target));
            if(target.disposition==="skip")this.execution.verifySelectedForProduction(p,choice(target),pin);
        }
        withFolderLock(p.root,"production:"+reviewed.planId,()=>{
        verifyFolderProductionPlanCurrent(readFolderProject(p.root),reviewed.plan);
        this.stores.tasks.createFolderProductionRun({planId:reviewed.planId,root:p.root,scope:reviewed.scope,projectId:p.project.id,plan:reviewed,
            targets:reviewed.plan.targets.map((t,i)=>{const pin=reviewed.pins[i];return {attemptId:attemptOf(reviewed.planId,t),state:blocked.has(i)||!pin||"blocked" in pin?"blocked":t.predecessor?.mode==="planned"?"waiting-tailframe":"pending",reason:blocked.get(i)??t.reason??(pin&&"blocked" in pin?pin.blocked:undefined)};})});
        });
        return this.status(p,reviewed.planId);
    }
    status(project:Pick<FolderProject,"root"|"project">,planId?:string){
        const scope=this.execution.scope(project);
        const describe=(id:string)=>{
            const stored=this.stores.tasks.folderProductionRun(id);
            if(!stored||stored.scope!==scope||stored.projectId!==project.project.id||stored.root!==project.root)throw Error("Unknown production run in this folder");
            const reviewed=verify(stored.plan);
            const rows=stored.targets.map((row,i)=>({...reviewed.plan.targets[i],...row,reason:row.reason??reviewed.plan.targets[i].reason,state:row.state as RowState}));
            const counts:Record<string,number>={};for(const row of rows)counts[row.state]=(counts[row.state]??0)+1;
            return {planId:id,state:stored.state as RunState,createdAt:stored.createdAt,rows,counts};
        };
        return planId?describe(planId):{runs:this.stores.tasks.listFolderProductionRuns(scope).map(describe)};
    }
    control(project:Pick<FolderProject,"root"|"project">,planId:string,action:"pause"|"resume"|"cancel"){
        this.status(project,planId);
        this.stores.tasks.controlFolderProductionRun(planId,action);
        return this.status(project,planId);
    }
    private update(run:StoredRun,row:StoredTarget,state:RowState,reason?:string,extra?:{expectedHash?:string;taskId?:string},requireRunning=false){
        return this.stores.tasks.updateFolderProductionTarget(run.planId,row.ordinal,row.state,{state,reason,...extra},requireRunning);
    }
    private load(run:StoredRun){
        if(fs.realpathSync(run.root)!==run.root)throw Error("Original production folder redirected");
        const p=readFolderProject(run.root);
        if(p.project.id!==run.projectId||this.execution.scope(p)!==run.scope)throw Error("Original production folder identity changed");
        return p;
    }
    private async observe(run:StoredRun,row:StoredTarget,p:FolderProject,reviewed:ReviewedFolderProductionPlan){
        const target=reviewed.plan.targets[row.ordinal];
        const history=this.execution.history(p,target.episodeId,target.clipId);
        const attempt=history.attempts.find(a=>a.id===row.attemptId);
        if(!attempt){
            const task=this.stores.tasks.get(taskOf(run.scope,row.attemptId));
            if(task){this.update(run,row,"reconciling","Original durable task exists but portable attempt receipt is unavailable",{taskId:task.id});return true;}
            return false;
        }
        const status=attempt.status;
        const taskId=attempt.taskId;
        if(row.taskId&&row.taskId!==taskId||row.expectedHash&&attempt.inputHash!==row.expectedHash||taskId!==taskOf(run.scope,row.attemptId)){
            this.update(run,row,"blocked","Original task receipt differs from reviewed attempt");return true;
        }
        if(attempt.pending&&status!=="registered"&&!["queued","running"].includes(status)){
            this.update(run,row,"reconciling","Original upstream receipt unknown; explicit reconciliation required",{taskId});
            // Never begin a fresh attempt. Existing service can recover this
            // exact upstream task when the backend attests reclaim support.
            if(attempt.canReclaim&&row.state!=="reconciling")try{
                await this.execution.reclaim(p,{episodeId:target.episodeId,clipId:target.clipId,attemptId:row.attemptId});
            }catch{/* retain the original receipt and wait */}
            return true;
        }
        if(["queued","running","awaiting_confirmation"].includes(status)){
            this.update(run,row,"running",undefined,{taskId});return true;
        }
        if(status==="succeeded"){
            if(attempt.capture?.state==="selected"){
                try{
                    if(p.episodes[target.episodeId].selections[target.clipId]?.takeId!==row.attemptId)throw Error("Selected result was changed after capture");
                    this.execution.verifySelectedForProduction(p,choice(target),fixedPin.parse(reviewed.pins[row.ordinal]));
                    this.update(run,row,"completed",undefined,{taskId});
                }catch(error){this.update(run,row,"blocked",errorText(error),{taskId});}
            }else if(["captured","selection-skipped","terminal"].includes(attempt.capture?.state??"")){
                this.update(run,row,"blocked",attempt.capture?.reason??"Result archived, but selection was not adopted",{taskId});
            }else this.update(run,row,attempt.capture?.state==="blocked"?"reconciling":"capturing",attempt.capture?.reason,{taskId});
            return true;
        }
        if(status==="registered"){
            if(row.state==="reconciling"&&row.reason){
                this.update(run,row,"blocked","Exact original reservation could not be admitted; resume it manually or close its original receipt: "+row.reason,{taskId});
                return true;
            }
            return false;
        }
        this.update(run,row,status==="failed"?"failed":"blocked","Original task "+status,{taskId});return true;
    }
    private dependency(run:StoredRun,row:StoredTarget,p:FolderProject,reviewed:ReviewedFolderProductionPlan){
        const pred=reviewed.plan.targets[row.ordinal].predecessor;
        if(!pred)return true;
        if(folderExecutionHash(folderClipInput(p,pred.episodeId,pred.clipId))!==pred.creativeInputHash)throw Error("Predecessor creative input changed");
        const selection=p.episodes[pred.episodeId]?.selections[pred.clipId];
        if(pred.mode==="selected"){
            const included=reviewed.plan.targets.findIndex(t=>locator(t)===locator(pred));
            if(included>=0&&reviewed.plan.targets[included].disposition==="skip"&&run.targets[included].state!=="skipped"){
                if(terminal.has(run.targets[included].state))throw Error("Reviewed skipped predecessor did not verify");
                return false;
            }
            if(folderSelectionVersion(p,pred.episodeId,pred.clipId)!==pred.selectionVersion||selection?.takeId!==pred.takeId||selection.sha256!==pred.sha256)throw Error("Reviewed predecessor selection changed");
            const attempt=readFolderHistory(p,pred.episodeId,pred.clipId).attempts.find(a=>a.id===pred.takeId);
            if(!attempt||attempt.inputHash!==pred.inputHash)throw Error("Reviewed predecessor receipt changed");
            return true;
        }
        const index=reviewed.plan.targets.findIndex(t=>locator(t)===locator(pred)),parent=run.targets[index];
        if(!parent)throw Error("Reviewed predecessor missing");
        if(parent.state!=="completed"){
            if(terminal.has(parent.state))throw Error("Predecessor did not complete: "+locator(pred));
            return false;
        }
        if(selection?.takeId!==parent.attemptId)throw Error("Selected predecessor differs from this run's exact result");
        return true;
    }
    private async step(run:StoredRun,row:StoredTarget,p:FolderProject,reviewed:ReviewedFolderProductionPlan){
        const target=reviewed.plan.targets[row.ordinal],pin=fixedPin.parse(reviewed.pins[row.ordinal]);
        if(await this.observe(run,row,p,reviewed))return;
        if(run.state!=="running"){
            if(run.state==="cancelled")this.update(run,row,"cancelled","Remaining production cancelled");
            return;
        }
        if(this.stopping||this.stores.tasks.folderProductionRun(run.planId)?.state!=="running")return;
        this.assertNoUnresolvedAttempt(p,target,row.attemptId,run.planId);
        if(!this.dependency(run,row,p,reviewed)){
            if(row.state!=="waiting-tailframe")this.update(run,row,"waiting-tailframe");
            return;
        }
        if(folderExecutionHash(folderClipInput(p,target.episodeId,target.clipId))!==target.creativeInputHash||
            folderSelectionVersion(p,target.episodeId,target.clipId)!==target.selectionVersion)throw Error("Reviewed creative input or selection changed: "+locator(target));
        if(target.disposition==="skip"){
            this.execution.verifySelectedForProduction(p,choice(target),pin);
            this.update(run,row,"skipped",undefined,undefined,true);return;
        }
        const live=await this.execution.preview(p,choice(target));
        if(live.input.workflowRevision!==pin.workflowRevision||live.input.routeHash!==pin.routeHash||
            folderExecutionHash(live.input.clip)!==target.creativeInputHash||live.selectionVersion!==target.selectionVersion)throw Error("Reviewed workflow/creative/selection basis changed");
        if(target.predecessor?.mode==="planned"){
            const i=reviewed.plan.targets.findIndex(t=>locator(t)===locator(target.predecessor!));
            if(live.input.tailFrame?.sourceTakeId!==run.targets[i].attemptId)throw Error("First frame is not this run's predecessor");
        }else if(target.predecessor?.mode==="selected"&&live.input.tailFrame?.sourceTakeId!==target.predecessor.takeId)throw Error("First frame is not reviewed predecessor");
        const batch=this.batchBindings.get(run.planId)?.entries.get(folderBatchKey(target.episodeId,target.clipId));
        // A queued target may only use the reviewed local lane after confirming
        // its present admission and route. Older plans retain serial dispatch.
        const queue=pin.localQueue&&live.localQueue?.id===pin.localQueue.id&&live.localQueue.routeHash===pin.routeHash&&batch?.registered
            ?pin.localQueue.id:undefined;
        if(this.activeTargets(run).some(r=>r.ordinal!==row.ordinal)&&(!queue||!this.canQueue(run,row,reviewed)))return;
        if(row.expectedHash&&row.expectedHash!==live.inputHash)throw Error("Original reserved attempt input changed");
        // Persist the exact request hash before admission. The callback is
        // invoked under the service's authoring lock immediately before its
        // durable reservation; pause/cancel during async preflight stops it.
        if(!this.update(run,row,"submitting",undefined,{expectedHash:live.inputHash},true))return;
        const gate=()=>{
            if(this.stopping||this.stores.tasks.folderProductionRun(run.planId)?.state!=="running")throw Error("Production paused, cancelled or Backend stopping before admission");
        };
        const request={...choice(target),attemptId:row.attemptId,expectedHash:live.inputHash,selectIfUnchanged:{selectionVersion:target.selectionVersion}};
        try{
            const result=await this.execution.run(p,request,gate,batch,run.planId,queue);
            this.stores.tasks.updateFolderProductionTarget(run.planId,row.ordinal,"submitting",{state:"running",taskId:result.attempt!.taskId});
        }catch(error){
            // Keep submitting/receipt unresolved across restart; a later tick
            // may prove exact original reservation or non-admission.
            if(this.stopping)return;
            const latest=this.stores.tasks.folderProductionRun(run.planId);
            if(latest?.state==="cancelled"&&!this.stores.tasks.get(taskOf(run.scope,row.attemptId))){
                let registered=true;
                try{registered=this.execution.history(this.load(run),target.episodeId,target.clipId).attempts.some(a=>a.id===row.attemptId);}catch{/* unknown */}
                this.stores.tasks.updateFolderProductionTarget(run.planId,row.ordinal,"submitting",{state:registered?"reconciling":"cancelled",reason:errorText(error)});
            }
            else if(latest?.state==="running"){
                // No portable receipt means no successful admission can have
                // occurred (service publishes the journal first). Fail closed
                // rather than retry unknown transient backend failures.
                let registered=false;
                try{registered=this.execution.history(this.load(run),target.episodeId,target.clipId).attempts.some(a=>a.id===row.attemptId);}catch{registered=true;}
                if(!registered)this.stores.tasks.updateFolderProductionTarget(run.planId,row.ordinal,"submitting",{state:"blocked",reason:errorText(error)});
                else this.stores.tasks.updateFolderProductionTarget(run.planId,row.ordinal,"submitting",{state:"reconciling",reason:errorText(error)});
            }
        }
    }
    private activeTargets(run:StoredRun){
        return run.targets.filter(r=>["running","capturing","submitting"].includes(r.state));
    }
    private canQueue(run:StoredRun,row:StoredTarget,reviewed:ReviewedFolderProductionPlan){
        const active=this.activeTargets(run).filter(r=>r.ordinal!==row.ordinal);
        if(!active.length)return true;
        const pin=reviewed.pins[row.ordinal];
        if(!pin||"blocked" in pin||!pin.localQueue||!this.execution.productionQueueCapacity)return false;
        const queue=pin.localQueue,target=reviewed.plan.targets[row.ordinal];
        const entry=this.batchBindings.get(run.planId)?.entries.get(folderBatchKey(target.episodeId,target.clipId));
        if(!entry?.registered||active.length>=this.execution.productionQueueCapacity(queue.channelId))return false;
        // Do not switch workflow, engine or channel while its original tasks
        // are unconfirmed. Only exact, same-lane admissions can fill the queue.
        return active.every(r=>{
            const other=reviewed.pins[r.ordinal],task=r.taskId&&this.stores.tasks.get(r.taskId);
            return other&&!("blocked" in other)&&other.localQueue?.id===queue.id&&other.localQueue.routeHash===queue.routeHash&&other.localQueue.channelId===queue.channelId
                &&task&&task.id===taskOf(run.scope,r.attemptId)&&task.kind==="canvas-video"
                &&task.input.fixedLocalPromptQueue===queue.id&&task.input.canvasBatch&&task.input.workflowRevisionPin
                &&(task.status==="succeeded"||this.stores.tasks.events(task.id).some(e=>e.type==="engine_submitted"&&typeof e.payload.engineTaskId==="string"));
        });
    }
    async tick(limit=20){
        if(this.busy||this.stopping)return;
        this.busy=true;
        try{
            this.execution.settleCaptureIntents(limit);
            for(const id of [...this.queueHolds.keys()])if(this.stores.tasks.folderProductionRun(id)?.state!=="running")await this.releaseQueue(id);
            for(const id of this.stores.tasks.listFolderProductionRuns()){
                const run=this.stores.tasks.folderProductionRun(id);if(!run)continue;
                if(run.targets.every(row=>terminal.has(row.state))){this.stores.tasks.finishFolderProductionRun(id);this.batchBindings.delete(id);await this.releaseQueue(id);continue;}
                const reviewed=verify(run.plan);
                let p:FolderProject;try{p=this.load(run);}catch(error){
                    for(const row of run.targets.filter(r=>!terminal.has(r.state)&&["pending","waiting-tailframe"].includes(r.state)))this.update(run,row,"blocked",errorText(error));
                    this.stores.tasks.finishFolderProductionRun(id);await this.releaseQueue(id);continue;
                }
                if(run.state==="running")await this.ensureBatch(p,reviewed);else await this.releaseQueue(id);
                // Observe existing targets first. Only a proven same-workflow local
                // prompt queue can admit independent work ahead of completion.
                for(const row of run.targets.filter(r=>["running","capturing","reconciling","submitting"].includes(r.state)).slice(0,limit)){
                    try{if(await this.observe(run,row,p,reviewed))continue;
                        if(run.state==="cancelled"){
                            const target=reviewed.plan.targets[row.ordinal];
                            const registered=this.execution.history(p,target.episodeId,target.clipId).attempts.some(a=>a.id===row.attemptId);
                            if(registered)this.update(run,row,"reconciling","Cancelled remaining work; close or reconcile original registered attempt before new generation");
                            else this.update(run,row,"cancelled","Remaining production cancelled");
                        }else if(run.state==="running")await this.step(run,row,p,reviewed);
                    }catch(error){this.update(run,row,"blocked",errorText(error));}
                }
                const current=this.stores.tasks.folderProductionRun(id);if(!current)continue;
                const elsewhereActive=this.stores.tasks.listFolderProductionRuns().some(other=>other!==id&&
                    this.stores.tasks.folderProductionRun(other)?.targets.some(r=>["running","submitting","capturing"].includes(r.state)));
                if(current.state==="running"&&!elsewhereActive){
                    let processed=0,latest=current;
                    const hasQueueProof=reviewed.pins.some(pin=>pin&&!("blocked" in pin)&&pin.localQueue);
                    if(this.activeTargets(current).length&&!hasQueueProof)continue;
                    for(const row of current.targets.filter(r=>["pending","waiting-tailframe"].includes(r.state))){
                        if(latest.state!=="running")break;
                        if(!this.canQueue(latest,row,reviewed))continue;
                        if(processed>=limit)break;
                        const pred=reviewed.plan.targets[row.ordinal].predecessor;
                        if(pred?.mode==="planned"){
                            const parent=latest.targets[reviewed.plan.targets.findIndex(t=>locator(t)===locator(pred))];
                            if(parent&&!terminal.has(parent.state))continue;
                        }
                        processed++;
                        // A captured predecessor can alter file selection during a prior iteration;
                        // fresh reads are authoritative before every new admission.
                        try{await this.step(latest,row,p,reviewed);}catch(error){this.update(latest,row,"blocked",errorText(error));}
                        const refreshed=this.stores.tasks.folderProductionRun(id);if(!refreshed)break;latest=refreshed;
                        if(!hasQueueProof&&this.activeTargets(latest).length)break;
                    }
                }
                this.stores.tasks.finishFolderProductionRun(id);
                const settled=this.stores.tasks.folderProductionRun(id);
                if(settled?.state!=="running")await this.releaseQueue(id);
            }
        }finally{this.busy=false;}
    }
    startWorker(intervalMs=3000){
        this.stopping=false;
        const wake=()=>{void this.tick().catch(error=>console.error("Folder production worker:",error));};
        const timer=setInterval(wake,intervalMs),initial=setTimeout(wake,0);
        timer.unref();initial.unref();
        return ()=>{this.stopping=true;clearInterval(timer);clearTimeout(initial);for(const id of this.queueHolds.keys())void this.releaseQueue(id);};
    }
}

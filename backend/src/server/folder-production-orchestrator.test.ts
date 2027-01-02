import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {initFolderProject,readFolderProject,hashFolderFile} from "@basketikun/canvas-agent/drama/folder-project";
import {folderExecutionHash,folderClipInput} from "@basketikun/canvas-agent/drama/folder-execution";
import {folderSelectionVersion} from "@basketikun/canvas-agent/drama/folder-transactions";

function fixture(t:test.TestContext,size=100){
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-orchestration-pressure-")),root=path.join(tmp,"production");
    // Registered first: close every DB before removing its fixture on Windows.
    let closeDatabase:(()=>void)|undefined;
    const onDatabaseClose=(close:()=>void)=>{closeDatabase=close;};
    t.after(()=>{try{closeDatabase?.();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100});}});
    initFolderProject(root,{id:"pressure",title:"Production"});
    const put=(relative:string,value:unknown)=>{
        const file=path.join(root,relative);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const episodes=["ep-a","ep-b","ep-c"];
    put("project.json",{formatVersion:1,id:"pressure",title:"Production",episodes});
    const targets:{episodeId:string;clipId:string}[]=[];
    for(const ep of episodes){
        const base="episodes/"+ep,ids=Array.from({length:size},(_,i)=>"clip-"+(i+1));
        const edge=(from:string,to:string)=>({from,to,tailFrame:true,motionContext:false,reason:"explicit tail"});
        const boundaries=[edge("clip-1","clip-2"),edge("clip-2","clip-3"),edge("clip-4","clip-5")];
        put(base+"/episode.json",{id:ep,title:ep,scenes:["scene"],boundaries});
        put(base+"/script.md","Story");
        put(base+"/scenes/scene.json",{id:"scene",shots:ids.map(id=>({id:"shot-"+id,duration:5,characters:[]})),clips:ids.map(id=>({id,shotIds:["shot-"+id]}))});
        put(base+"/selections.json",{});
        for(const id of ids){put(base+"/prompts/"+id+".md","Original "+ep+"/"+id);targets.push({episodeId:ep,clipId:id});}
    }
    return {tmp,root,put,targets,onDatabaseClose,read:()=>readFolderProject(root,{includeSourceFiles:true})};
}

const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),"folder-orchestration-data-"));
process.env.INFINITE_CANVAS_DATA_DIR=dataRoot;process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(dataRoot,"archive");
test.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true,maxRetries:5,retryDelay:100}));

type Project=ReturnType<typeof readFolderProject>;
type Locator={episodeId:string;clipId:string};
type Choice=Locator&{model:string;size?:string};
type RunRequest=Choice&{attemptId:string;expectedHash:string;selectIfUnchanged?:{selectionVersion:string}};
const key=(v:Locator)=>v.episodeId+"/"+v.clipId;
const workflowRevision="v1:"+"a".repeat(64),routeHash="b".repeat(64),scope="c".repeat(64);

/** Controlled executor observations. The orchestrator itself uses its real
 * SQLite persistence; only external engine/task settlement is deterministic.
 * No engine API, generated media or network is invoked. */
function controlledExecutor(){
    const runs=new Map<string,{request:RunRequest;taskId:string;status:string;pending:boolean;capture?:{state:string;reason?:string}}>();
    const submits:string[]=[],reclaims:string[]=[];
    const inputs=new Map<string,ReturnType<typeof folderClipInput>>();
    function preview(project:Project,choice:Choice){
        const clip=folderClipInput(project,choice.episodeId,choice.clipId);
        const input={clip,model:choice.model,size:choice.size,workflowRevision,engineModel:"fixture",channelId:"fixture",routeHash};
        inputs.set(key(choice),clip);
        return {input,inputHash:folderExecutionHash(input),selectionVersion:folderSelectionVersion(project,choice.episodeId,choice.clipId)};
    }
    const service={
        scope:(_project:Project)=>scope,
        previewFrozen:async(project:Project,choice:Choice)=>preview(project,choice),
        preview:async(project:Project,choice:Choice)=>{
            const base=preview(project,choice),from=base.input.clip.incomingBoundary?.tailFrame?base.input.clip.incomingBoundary.from:undefined;
            if(!from)return base;
            const selected=project.episodes[choice.episodeId].selections[from];
            if(!selected?.takeId)throw Error("Fixture predecessor not selected");
            const input={...base.input,tailFrame:{sourceTakeId:selected.takeId}};
            return {...base,input,inputHash:folderExecutionHash(input)};
        },
        run:async(_project:Project,request:RunRequest)=>{
            const taskId="folder-video-"+folderExecutionHash([scope,request.attemptId]);
            const existing=runs.get(request.attemptId);
            if(existing)return {attempt:{id:request.attemptId,taskId,inputHash:existing.request.expectedHash},status:existing.status,pending:existing.pending};
            submits.push(key(request));
            const row={request,taskId,status:"running",pending:false};
            runs.set(request.attemptId,row);
            // One submission response is lost after admission; original
            // task can still be discovered from service history.
            if(key(request)==="ep-b/clip-1"){row.status="awaiting_confirmation";row.pending=true;throw Error("fixture response lost after admission");}
            return {attempt:{id:request.attemptId,taskId,inputHash:request.expectedHash},status:row.status,pending:row.pending};
        },
        history:(_project:Project,episodeId:string,clipId:string)=>{
            const row=[...runs.values()].find(r=>r.request.episodeId===episodeId&&r.request.clipId===clipId);
            return {attempts:row?[{id:row.request.attemptId,taskId:row.taskId,scope,inputHash:row.request.expectedHash,
                status:row.status,pending:row.pending,canReclaim:row.pending,...(row.capture?{capture:row.capture}:{})}]:[],takes:[]};
        },
        settleCaptureIntents:(_limit?:number)=>0,
        reclaim:async(_project:Project,target:Locator&{attemptId:string})=>{
            reclaims.push(key(target));const row=runs.get(target.attemptId)!;
            return {attempt:{id:target.attemptId,taskId:row.taskId},status:row.status,pending:row.pending};
        },
        verifySelectedForProduction:()=>true,
    };
    return {service,runs,submits,reclaims,inputs};
}

test("300 clips across 3 episodes: reviewed durable production isolates failures and resumes original attempts after restart",{timeout:300000},async t=>{
    const f=fixture(t),mock=controlledExecutor();
    const previous=process.env.INFINITE_CANVAS_DATA_DIR,previousMedia=process.env.INFINITE_CANVAS_MEDIA_DIR;
    process.env.INFINITE_CANVAS_DATA_DIR=dataRoot;process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(dataRoot,"archive");
    const [{BackendDatabase},{createStores},{FolderProductionOrchestrator}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("./folder-orchestrator.js")]);
    const database=path.join(f.tmp,"runtime.sqlite");
    let db=new BackendDatabase(database),stores=createStores(db);f.onDatabaseClose(()=>db.close());
    // Only the external executor is controlled; scheduling, persistence,
    // scope validation, and graph planning are the actual implementation.
    let orchestrator=new FolderProductionOrchestrator(stores,mock.service as never);
    t.after(()=>{if(previous===undefined)delete process.env.INFINITE_CANVAS_DATA_DIR;else process.env.INFINITE_CANVAS_DATA_DIR=previous;
        if(previousMedia===undefined)delete process.env.INFINITE_CANVAS_MEDIA_DIR;else process.env.INFINITE_CANVAS_MEDIA_DIR=previousMedia;});
    const request={targets:[...f.targets].reverse(),model:"fixture::fixed",size:"864x480",skipCurrentSelected:false};
    const preview=await orchestrator.preview(f.read(),request);
    assert.equal(mock.submits.length,0);
    const plan=preview;
    const started:any=await orchestrator.start(f.read(),plan);
    const planId=started.planId??plan.planId??plan.id;
    const status=()=>orchestrator.status(f.read(),planId);
    const initial:any=await status();
    assert.equal(initial.rows.length,300);
    assert.equal(new Set(initial.rows.map((r:any)=>r.attemptId)).size,300);
    assert.deepEqual(initial.rows.map((r:any)=>key(r)),f.targets.map(key));
    const ids=new Map(initial.rows.map((r:any)=>[key(r),r.attemptId]));
    const again:any=await orchestrator.start(f.read(),plan);
    assert.equal(again.planId,planId);
    assert.equal(mock.submits.length,0);
    // Change a targeted prompt after review. That target cannot start with
    // a silently substituted new input; other episodes must proceed.
    f.put("episodes/ep-c/prompts/clip-100.md","Changed after reviewed plan");
    const tick=()=>orchestrator.tick(32);
    for(let i=0;i<30 && mock.submits.length===0;i++)await tick();
    assert.ok(mock.submits.length>0);
    await orchestrator.control(f.read(),planId,"pause");
    const paused=mock.submits.length;
    await tick();await tick();assert.equal(mock.submits.length,paused);
    // Backend process/store recreation must recover same production run.
    db.close();db=new BackendDatabase(database);stores=createStores(db);
    orchestrator=new FolderProductionOrchestrator(stores,mock.service as never);
    const resumed:any=await status();
    assert.equal(resumed.state,"paused");
    assert.deepEqual(resumed.rows.map((r:any)=>r.attemptId),initial.rows.map((r:any)=>r.attemptId));
    await orchestrator.control(f.read(),planId,"resume");
    let last:any;
    for(let i=0;i<600;i++){
        // Controlled terminal receipt results for independent runs. The lost
        // submission remains unresolved and must not be replaced or release
        // its dependents; failure and adoption conflict are independent.
        for(const row of mock.runs.values()){
            const id=key(row.request);
            if(id==="ep-b/clip-1")continue;
            if(row.status!=="running")continue;
            if(id==="ep-a/clip-1"){row.status="failed";row.pending=false;}
            else{
                row.status="succeeded";row.pending=false;
                row.capture=id==="ep-c/clip-4"?{state:"selection-skipped",reason:"selection changed"}:{state:"selected"};
                if(row.capture.state==="selected"){
                    const file="media/videos/"+row.request.episodeId+"-"+row.request.clipId+".mp4";
                    f.put(file,"Archived fixture "+id);
                    const selections="episodes/"+row.request.episodeId+"/selections.json";
                    const all=JSON.parse(fs.readFileSync(path.join(f.root,selections),"utf8"));
                    all[row.request.clipId]={file,sha256:hashFolderFile(f.root,file),takeId:row.request.attemptId};
                    f.put(selections,all);
                }
            }
        }
        await tick();last=await status();
        const row=last.rows.find((r:any)=>key(r)==="ep-c/clip-99");
        if(mock.submits.includes("ep-c/clip-99")&&["completed","failed","blocked"].includes(row?.state))break;
    }
    const rows=new Map<string,any>(last.rows.map((r:any)=>[key(r),r]));
    t.diagnostic("300-target real temporary SQLite run observed "+mock.submits.length+" controlled executor admissions");
    assert.ok(mock.submits.includes("ep-c/clip-99"),"an independent target after failure must continue");
    assert.equal(mock.submits.filter(id=>id==="ep-b/clip-1").length,1);
    assert.equal(mock.submits.includes("ep-a/clip-2"),false);
    assert.equal(mock.submits.includes("ep-a/clip-3"),false);
    assert.equal(mock.submits.includes("ep-b/clip-2"),false);
    assert.equal(mock.submits.includes("ep-c/clip-5"),false);
    assert.equal(mock.submits.includes("ep-c/clip-100"),false);
    assert.ok(mock.submits.includes("ep-a/clip-5"),"verified selected predecessor releases successor");
    assert.equal(rows.get("ep-b/clip-1")?.state,"reconciling");
    assert.equal(rows.get("ep-a/clip-1")?.state,"failed");
    assert.equal(rows.get("ep-a/clip-2")?.state,"blocked");
    for(const row of last.rows)assert.equal(row.attemptId,ids.get(key(row)));
    assert.equal(new Set(mock.submits).size,mock.submits.length);
    await orchestrator.control(f.read(),planId,"cancel");
    const count=mock.submits.length;await tick();assert.equal(mock.submits.length,count);
    const cancelled:any=await status();assert.equal(cancelled.state,"cancelled");
});

test("more waiting dependency rows than the tick budget cannot starve a later independent target",{timeout:30000},async t=>{
    const f=fixture(t,45),mock=controlledExecutor(),episodeId="ep-b";
    const file="episodes/"+episodeId+"/episode.json";
    const ep=JSON.parse(fs.readFileSync(path.join(f.root,file),"utf8"));
    ep.boundaries=Array.from({length:40},(_,i)=>({from:"clip-"+(i+1),to:"clip-"+(i+2),tailFrame:true,motionContext:false,reason:"explicit chain"}));
    f.put(file,ep);
    const previous=process.env.INFINITE_CANVAS_DATA_DIR,previousMedia=process.env.INFINITE_CANVAS_MEDIA_DIR;
    process.env.INFINITE_CANVAS_DATA_DIR=dataRoot;process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(dataRoot,"archive");
    t.after(()=>{if(previous===undefined)delete process.env.INFINITE_CANVAS_DATA_DIR;else process.env.INFINITE_CANVAS_DATA_DIR=previous;
        if(previousMedia===undefined)delete process.env.INFINITE_CANVAS_MEDIA_DIR;else process.env.INFINITE_CANVAS_MEDIA_DIR=previousMedia;});
    const [{BackendDatabase},{createStores},{FolderProductionOrchestrator}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("./folder-orchestrator.js")]);
    const db=new BackendDatabase(path.join(f.tmp,"runtime.sqlite"));f.onDatabaseClose(()=>db.close());
    const orchestrator=new FolderProductionOrchestrator(createStores(db),mock.service as never);
    const preview=await orchestrator.preview(f.read(),{targets:f.targets.filter(t=>t.episodeId===episodeId),model:"fixture::fixed"});
    const run:any=await orchestrator.start(f.read(),preview);
    for(let i=0;i<5&&!mock.submits.includes("ep-b/clip-42");i++)await orchestrator.tick(4);
    const result:any=orchestrator.status(f.read(),run.planId);
    assert.deepEqual(mock.submits,["ep-b/clip-1","ep-b/clip-42"]);
    assert.equal(result.rows[0].state,"reconciling");
    assert.equal(result.rows.filter((r:any)=>r.state==="waiting-tailframe").length,40);
    assert.equal(mock.submits.filter(x=>x==="ep-b/clip-1").length,1);
});

test("new explicit review cannot duplicate cancelled unresolved generation, but definite failure permits re-review",async t=>{
    const f=fixture(t,6),mock=controlledExecutor();
    const [{BackendDatabase},{createStores},{FolderProductionOrchestrator}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("./folder-orchestrator.js")]);
    const db=new BackendDatabase(path.join(f.tmp,"runtime.sqlite"));f.onDatabaseClose(()=>db.close());
    const stores=createStores(db),orchestrator=new FolderProductionOrchestrator(stores,mock.service as never);
    const unknown={targets:[{episodeId:"ep-b",clipId:"clip-1"}],model:"fixture::fixed"};
    const initial=await orchestrator.preview(f.read(),unknown);
    await orchestrator.start(f.read(),initial);
    await orchestrator.tick();
    assert.deepEqual(mock.submits,["ep-b/clip-1"]);
    await orchestrator.control(f.read(),initial.planId,"cancel");
    const revised=await orchestrator.preview(f.read(),unknown);
    assert.notEqual(revised.planId,initial.planId);
    assert.match((revised.pins[0] as {blocked:string}).blocked,/Original Clip attempt remains unresolved/);
    const blocked=await orchestrator.start(f.read(),revised);
    assert.equal("rows" in blocked&&blocked.rows[0].state,"blocked");
    await orchestrator.tick();
    assert.deepEqual(mock.submits,["ep-b/clip-1"]);
    // The original provider definitively reports failure; a NEW explicit
    // review may authorize a different attempt, not the old unknown attempt.
    const original=[...mock.runs.values()][0];original.status="failed";original.pending=false;
    await orchestrator.tick();
    const afterFailure=await orchestrator.preview(f.read(),unknown);
    assert.equal((afterFailure.pins[0] as {workflowRevision:string}).workflowRevision,workflowRevision);
    const retry=await orchestrator.start(f.read(),afterFailure);
    assert.equal("rows" in retry&&retry.rows[0].state,"pending");
    await orchestrator.tick();
    assert.deepEqual(mock.submits,["ep-b/clip-1","ep-b/clip-1"]);
    assert.equal(mock.runs.size,2);
});

test("durable reviewed production exposes its whole batch before first per-Clip admission", async t=>{
    const f=fixture(t),mock=controlledExecutor();
    const [{BackendDatabase},{createStores},{FolderProductionOrchestrator},{folderBatchKey}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("./folder-orchestrator.js"),import("./folder-batch-journal.js")]);
    const db=new BackendDatabase(path.join(f.tmp,"journal.sqlite")),stores=createStores(db);f.onDatabaseClose(()=>db.close());
    const manifests:any[]=[],bindings:any[]=[];
    const service={...mock.service,registerProductionBatch:async(_p:unknown,planId:string,targets:any[])=>{
        manifests.push({planId,targets});
        assert.equal(mock.submits.length,0);
        return new Map(targets.map(t=>[folderBatchKey(t.episodeId,t.clipId),{binding:{id:planId,key:folderBatchKey(t.episodeId,t.clipId)},registered:true}]));
    },run:async(p:any,r:any,_gate:any,batch:any,planId:string)=>{
        assert.ok(batch?.binding);assert.equal(batch.binding.id,planId);
        bindings.push(batch.binding);
        return mock.service.run(p,r);
    }};
    const orchestrator=new FolderProductionOrchestrator(stores,service as never);
    const selected=f.targets.slice(0,3);
    const reviewed=await orchestrator.preview(f.read(),{targets:selected,model:"fixture::fixed",size:"864x480",skipCurrentSelected:false});
    await orchestrator.start(f.read(),reviewed);
    await orchestrator.tick(8);
    assert.equal(manifests.length,1);assert.equal(manifests[0].targets.length,3);
    assert.equal(bindings.length,1);assert.equal(mock.submits.length,1);
    assert.equal((orchestrator.status(f.read(),reviewed.planId) as any).rows.length,3);
});

test("same fixed native queue admits independent targets ahead, preserves exact dependencies and pause/restart",async t=>{
    const f=fixture(t,8),mock=controlledExecutor();
    const [{BackendDatabase},{createStores},{FolderProductionOrchestrator},{folderBatchKey}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("./folder-orchestrator.js"),import("./folder-batch-journal.js")]);
    const database=path.join(f.tmp,"lookahead.sqlite");
    let db=new BackendDatabase(database),stores=createStores(db);f.onDatabaseClose(()=>db.close());
    const proof={id:"v1:"+"d".repeat(64),routeHash,channelId:"fixture"};
    const otherProof={...proof,id:"v1:"+"e".repeat(64)};
    let capacity=3;
    const admissions:Array<{clipId:string;queue?:string}>=[];
    const service={...mock.service,
        previewFrozen:async(p:Project,c:Choice)=>({...await mock.service.previewFrozen(p,c),localQueue:c.clipId==="clip-7"?otherProof:proof}),
        preview:async(p:Project,c:Choice)=>({...await mock.service.preview(p,c),localQueue:c.clipId==="clip-7"?otherProof:proof}),
        productionQueueCapacity:()=>capacity,
        registerProductionBatch:async(_p:unknown,planId:string,targets:any[])=>new Map(targets.map(r=>[folderBatchKey(r.episodeId,r.clipId),{binding:{id:planId,key:folderBatchKey(r.episodeId,r.clipId)},registered:true}])),
        run:async(p:Project,r:RunRequest,_gate:unknown,batch:any,_planId:string,queue?:string)=>{
            const result=await mock.service.run(p,r);
            if(!stores.tasks.get(result.attempt.taskId)){
                admissions.push({clipId:r.clipId,queue});
                stores.tasks.create(result.attempt.taskId,"canvas-video",{model:r.model,fixedLocalPromptQueue:queue,canvasBatch:batch.binding,workflowRevisionPin:{revision:workflowRevision}},{});
                stores.tasks.update(result.attempt.taskId,{status:"running"});
                stores.tasks.addEvent(result.attempt.taskId,"engine_submitted",{engineTaskId:"engine-"+r.clipId});
            }
            return result;
        }
    };
    let orchestrator=new FolderProductionOrchestrator(stores,service as never);
    const plan=await orchestrator.preview(f.read(),{targets:f.targets.slice(0,8),model:"fixture::fixed",size:"864x480",skipCurrentSelected:false});
    const run:any=await orchestrator.start(f.read(),plan);
    await orchestrator.tick(20);
    // 1->2->3, 4->5; 6 is independent. 7 is a different workflow; 8 waits for a slot.
    assert.deepEqual(mock.submits,["ep-a/clip-1","ep-a/clip-4","ep-a/clip-6"]);
    assert.ok(admissions.every(x=>x.queue===proof.id));
    assert.equal((orchestrator.status(f.read(),run.planId) as any).rows[1].state,"waiting-tailframe");
    orchestrator.control(f.read(),run.planId,"pause");
    await orchestrator.tick(20);assert.equal(mock.submits.length,3);
    db.close();db=new BackendDatabase(database);stores=createStores(db);
    orchestrator=new FolderProductionOrchestrator(stores,service as never);
    orchestrator.control(f.read(),run.planId,"resume");
    await orchestrator.tick(20);assert.equal(mock.submits.length,3,"original receipts consume queue capacity after restart");
    // No fresh attempt when the original is already running; preserve the
    // different queue and remaining dependency chain when cancelling.
    orchestrator.control(f.read(),run.planId,"cancel");
    await orchestrator.tick(20);
    assert.equal(mock.submits.length,3);
    const rows=(orchestrator.status(f.read(),run.planId) as any).rows;
    assert.equal(rows[1].state,"cancelled");
    assert.equal(rows[6].state,"cancelled");
    assert.equal(new Set(admissions.map(a=>a.clipId)).size,3);
});

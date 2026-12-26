import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { DramaPipeline } from "../drama/pipeline.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import type { PromptInput } from "../drama/pipeline/prompt-input.js";
import { startServer } from "../server.js";
import { registerDramaPipelineRoutes } from "./drama-pipeline-routes.js";

test("real HTTP and SQLite: partial prompts, atomic approval, stale versions, exact sample receipt, restart, retry and revoke", async t => {
    const dir = mkdtempSync(join(tmpdir(),"pipeline-review-http-"));
    const file = join(dir,"runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const now = new Date().toISOString();
    db.upsertCanvasFolder({id:"drama",name:"test",createdAt:now,isDrama:true});
    const episodes = [1,2].map(n=>({id:"ep"+n,episodeNumber:n,canvasId:null}));
    for(const ep of episodes) db.upsertDramaEpisode({...ep,dramaId:"drama",title:ep.id,synopsis:""});
    store.upsert({dramaId:"drama",status:"running",reviewMode:"every"});
    const inputs = new Map<string, PromptInput>(Array.from({length:15},(_,i)=>["s"+i,{
        projectId:"canvas",nodeId:"node",clipId:"clip"+i,contentFingerprint:"v"+i, hasSavedPrompt:i<8,
        activeWriter:i>=8,promptStatus:i<8?"ready":"running",issue:i<8?null:{code:"SEGMENT_PROMPT_EMPTY",message:"empty"}
    }]));
    let sampleFingerprint: string | undefined;
    const reader = {versionedReview:true, listEpisodes:()=>episodes,readEpisode:()=>({segments:[],canvasSegmentIds:new Map<string,string>()}),
        readPromptInputs:()=>inputs,readSampleFingerprint:()=>sampleFingerprint};
    const pipeline = new DramaPipeline({store,token:"test",segmentQueueReader:reader});
    // Capture dispatch decisions separately; never start actual generation.
    (pipeline as any).wake = () => {};
    const {app}= startServer(db,{url:"http://127.0.0.1",token:"test",port:0,origins:[]});
    registerDramaPipelineRoutes(app,pipeline,db);
    const server=app.listen(0,"127.0.0.1");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await pipeline.stop(); store.close();db.close();rmSync(dir,{recursive:true,force:true});});
    await once(server,"listening");
    const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}/drama/drama/pipeline`;
    const get=async()=> (await fetch(base+"/status",{headers:{Authorization:"Bearer test"}})).json() as Promise<any>;
    const post=async(path:string,body:object)=> {const r=await fetch(base+path,{method:"POST",headers:{Authorization:"Bearer test","Content-Type":"application/json"},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
    for(const ep of episodes) for(const stage of ["prompts","video"]) {
        const id=ep.id+stage;
        store.enqueue({id,dramaId:"drama",episodeId:ep.id,kind:stage,stage,dedupeKey:id,payload:{episodeNumber:ep.episodeNumber}});
        if(stage==="prompts") store.succeed(id,{segments:15,created:15});
    }
    const partial=await get();
    assert.equal(partial.episodeReadiness.ep1.counts.ready,8);
    assert.equal(partial.episodeReadiness.ep1.review.action,"none");
    assert.equal(partial.inbox.filter((x:any)=>x.kind==="review").length,0);
    const attempt={episodeId:"ep1",kind:"content",expectedFingerprint:partial.episodeReadiness.ep1.contentFingerprint,operationId:"op-1"};
    assert.equal((await post("/approve",attempt)).status,400);
    assert.equal(store.reviewOperation("op-1"),undefined);
    assert.deepEqual(store.approvalTargets("drama","approve"),[]);
    for(const [id,value] of inputs) inputs.set(id,{...value,hasSavedPrompt:true,activeWriter:false,promptStatus:"ready",issue:null});
    const ready=await get();
    assert.equal(ready.episodeReadiness.ep1.review.action,"approve_content");
    assert.equal(ready.inbox.filter((x:any)=>x.kind==="review").length,2);
    const confirmed={...attempt,expectedFingerprint:ready.episodeReadiness.ep1.contentFingerprint};
    assert.equal((await post("/approve",confirmed)).status,200);
    assert.equal((await post("/approve",confirmed)).status,200);
    assert.deepEqual(store.reviewReceipts("drama").map(r=>r.operationId),["op-1"]);
    inputs.set("s14",{...inputs.get("s14")!,contentFingerprint:"edited"});
    assert.equal((await post("/approve",{...confirmed,operationId:"op-stale"})).status,409);
    assert.equal(store.reviewOperation("op-stale"),undefined);
    assert.equal((await get()).episodeReadiness.ep1.review.state,"changed");
    for (const id of ["s0","s14"]) {
        store.enqueue({id:"video-"+id,dramaId:"drama",episodeId:"ep1",kind:"segment_video",stage:"segment_video",
            dedupeKey:"video-"+id,payload:{episodeNumber:1,segmentId:id}});
    }
    const queue=(pipeline as any).queueIndex(store.listJobs("drama"));
    const gates=(pipeline as any).reviewGates("drama",queue,new Set(),new Set(),false);
    assert.equal(queue.permission(store.job("video-s0"),store.get("drama"),gates),undefined);
    assert.match(queue.permission(store.job("video-s14"),store.get("drama"),gates),/等待审阅/);
    assert.ok(store.reviewOperation("op-1"),"the old receipt is retained");

    const render="ep1-render";
    store.enqueue({id:render,dramaId:"drama",episodeId:"ep1",kind:"render",stage:"render",dedupeKey:render,payload:{episodeNumber:1}});
    store.succeed(render,{storageKey:"video:old"});
    sampleFingerprint="a".repeat(64);
    store.upsert({dramaId:"drama",status:"running",reviewMode:"sample"});
    let next=await get();
    assert.deepEqual(next.approvals,[]);
    assert.equal(next.episodeReadiness.ep1.review.action,"approve_sample");
    assert.equal(next.episodeReadiness.ep2.review.sampleWaiting,true);
    // restart reads the exact same typed receipts and does not infer sample approval.
    const other = new DramaPipeline({store,token:"test",segmentQueueReader:reader});
    try {assert.deepEqual(other.status("drama").approvals,[]);} finally {await other.stop();}
    assert.equal((await post("/approve",{episodeId:"ep1",kind:"sample",expectedFingerprint:sampleFingerprint,operationId:"op-sample"})).status,200);
    assert.equal((await get()).episodeReadiness.ep2.review.sampleWaiting,undefined);
    sampleFingerprint="b".repeat(64);
    assert.equal((await get()).episodeReadiness.ep2.review.sampleWaiting,true);
    assert.equal((await post("/revoke",{episodeId:"ep1"})).status,200);
    assert.equal(store.reviewOperation("op-sample")?.revokedAt!==null,true);
    assert.equal((await post("/approve",{episodeId:"ep1",kind:"sample",expectedFingerprint:"a".repeat(64),operationId:"op-sample"})).status,200);
    assert.equal((await get()).episodeReadiness.ep2.review.sampleWaiting,true);
});

test("stale unbound prompt and missing known text receipt release slots without paid retry", async t => {
    const dir=mkdtempSync(join(tmpdir(),"prompt-orphan-rfc-"));
    const db=new BackendDatabase(join(dir,"runtime.sqlite"));
    const store=new PipelineStore(db.db);
    const pipeline=new DramaPipeline({store,token:"t",readRecoveryTask:async()=>null});
    (pipeline as any).wake=()=>{};
    t.after(async()=>{await pipeline.stop();store.close();db.close();rmSync(dir,{recursive:true,force:true});});
    store.upsert({dramaId:"drama"});
    for(const id of ["unbound","bound","live"]){
        store.enqueue({id,dramaId:"drama",episodeId:"ep",kind:"segment_prompt",stage:"segment_prompt",dedupeKey:id,
            payload:{episodeId:"ep",segmentId:id}});
        store.claimById(id);
    }
    store.markRunning("bound","original-id");
    db.db.prepare("UPDATE drama_pipeline_jobs SET started_at='2020-01-01T00:00:00Z',updated_at='2020-01-01T00:00:00Z'").run();
    assert.equal(store.recoverStaleRunning("drama",0,new Set(["live"])),1);
    assert.match(store.job("unbound")!.error!,/^PROMPT_SUBMISSION_UNVERIFIED/);
    assert.equal(store.job("live")?.status,"running");
    const {recoverTasks}=await import("../drama/pipeline/recovery.js");
    await recoverTasks("drama",(pipeline as any).recoveryPorts());
    assert.equal(store.jobPayload(store.job("bound")!).receiptMissingForTaskId,"original-id");
    db.db.prepare("UPDATE drama_pipeline_jobs SET updated_at='2020-01-01T00:00:00Z' WHERE id='bound'").run();
    await recoverTasks("drama",(pipeline as any).recoveryPorts());
    assert.equal(store.job("bound")?.status,"failed");
    assert.equal(store.job("bound")?.task_id,"original-id");
    assert.match(store.job("bound")!.error!,/^PROMPT_SUBMISSION_UNVERIFIED/);
    assert.equal(store.listJobs("drama",["queued"]).length,0);
});

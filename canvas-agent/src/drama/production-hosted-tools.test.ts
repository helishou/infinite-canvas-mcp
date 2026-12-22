import assert from "node:assert/strict";
import test from "node:test";
import { directorRunStartSchema } from "./production-contract.js";
import { productionToolRequest as cmd,executeProductionTool as invoke } from "./production-tools.js";

const identity={kind:"episode",id:"ep/1",runId:"run/2"},start={...identity,expectedRevision:0,idempotencyKey:"original",targets:[],scope:"episode_clips",inputBasis:"canvas",autoRender:true,forceRegenerate:false,videoSettings:{resolution:"1080p",aspectRatio:"9:16"}};
test("episode hosting freezes the exact scope and exposes only concrete original-run actions",()=>{
    const admitted=cmd("production_start_run",start);assert.equal(admitted.path,"/drama/episodes/ep%2F1/production/runs");
    assert.equal(directorRunStartSchema.parse((admitted as {body:unknown}).body).scope,"episode_clips");
    for(const bad of [{targets:["segment:s"]},{kind:"canvas"},{inputBasis:"published"},{scope:"selected"},{videoSettings:{resolution:"8K"}}])assert.throws(()=>cmd("production_start_run",{...start,...bad}));
    assert.throws(()=>cmd("production_start_run",{...start,scope:"selected",targets:["segment:s"]}));
    const root="/drama/episodes/ep%2F1/production/batches/run%2F2";
    assert.equal(cmd("production_get_batch",{...identity,afterEvent:7}).path,root+"?afterEvent=7");
    assert.equal(cmd("production_cancel_run",identity).path,root+"/cancel");
    assert.deepEqual(cmd("production_retry_run_step",{...identity,step:{kind:"clip",targetId:"clip"},operationId:"once"}),{method:"POST",path:root+"/retry-clip",body:{targetId:"clip",operationId:"once"}});
    assert.equal(cmd("production_retry_run_step",{...identity,step:{kind:"composition"},operationId:"once"}).path,root+"/retry-render");
    assert.throws(()=>cmd("production_retry_run_step",{...identity,step:{kind:"composition",targetId:"clip"},operationId:"once"}));
});
test("MCP receipt distinguishes frozen, sent and measured geometry and preserves cancellation without leaking private inputs",async()=>{
    const read=async()=>({ok:true,run:{runId:"run",status:"failed",eventStream:"/stream",hosted:{autoRender:true,cancelled:true,clips:[{targetId:"B",predecessorTargetId:"A",dependency:"tail",status:"blocked",reason:"无尾帧",uncertain:true,targetMetadata:{model:"planned",size:"1920x1088",width:1920,height:1088,finalWidth:1920,finalHeight:1080,secret:"do-not-leak"},actualRequestSize:{size:"1280x720",width:1280,height:720,secret:"do-not-leak"},actualModel:"real",actualWidth:864,actualHeight:480}]},settings:{hosted:{secret:"do-not-leak"}},executionSnapshot:{project:{secret:"do-not-leak"}}},noticePage:{events:[],cursor:12}});
    const result=await invoke({get:read,post:read} as never,"production_get_batch",{...identity,afterEvent:12}) as any;
    const row=result.run.hosted.clips[0]; assert.equal(row.predecessorTargetId,"A");assert.equal(row.uncertain,true);assert.equal(result.run.hosted.cancelled,true);
    assert.deepEqual(row.targetMetadata,{model:"planned",size:"1920x1088",width:1920,height:1088,finalWidth:1920,finalHeight:1080});assert.deepEqual(row.actualRequestSize,{size:"1280x720",width:1280,height:720});
    assert.deepEqual([row.actualModel,row.actualWidth,row.actualHeight],["real",864,480]);
    assert.equal(result.run.eventStream,"/stream");assert.equal(result.noticePage.cursor,12);assert.doesNotMatch(JSON.stringify(result),/do-not-leak/);
});

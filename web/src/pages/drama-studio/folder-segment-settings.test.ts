import test from "node:test";
import assert from "node:assert/strict";
import {folderClipResolution,folderSizeChange,folderContinuityDraft} from "./folder-segment-settings";
import {batchContinuityOps} from "./studio-batch-continuity";
import type {FolderSnapshot} from "@/services/folder-project-api";
const manifest={id:"ep",title:"episode",scenes:["a","b"],boundaries:[{from:"x",to:"y",tailFrame:true,motionContext:false,reason:"old"},{from:"y",to:"z",tailFrame:false,motionContext:false,reason:"keep"}]};
const snapshot={project:{videoSize:"864x480"},episodes:{ep:{...manifest,defaults:{videoSize:"480x864"},sceneRecords:{a:{clips:[{id:"x",videoSize:"864x480"},{id:"y"}]},b:{clips:[{id:"z"}]}}}},files:[{file:"episodes/ep/episode.json",text:JSON.stringify(manifest),sha256:"old"}]} as unknown as FolderSnapshot;
test("folder sizes preserve orientation, inherited default and per-clip CAS",()=>{
    const x=folderClipResolution(snapshot,"ep","x"),y=folderClipResolution(snapshot,"ep","y");
    assert.equal(x.effective,"864x480");assert.equal(y.effective,"480x864");
    const changes=folderSizeChange(snapshot,"ep",["x","y"],"720p");
    assert.deepEqual(changes.expected,{x:"864x480",y:null});
    assert.equal(changes.values.x,x.options.find(o=>o.tier==="720p")?.size);
    assert.equal(changes.values.y,y.options.find(o=>o.tier==="720p")?.size);
    assert.deepEqual(folderSizeChange(snapshot,"ep",["x","y"],null).values,{x:null,y:null});
});
test("folder batch continuity replaces intended adjacent boundaries in one manifest transaction",()=>{
    const ops=batchContinuityOps([{from:"x",to:"y",enabled:true}],"video-continuation");
    const draft=folderContinuityDraft(snapshot,"ep",ops),next=JSON.parse(draft.text);
    assert.equal(draft.baselineHash,"old");assert.deepEqual(next.boundaries.find((b:any)=>b.from==="y"),manifest.boundaries[1]);
    assert.equal(next.boundaries.find((b:any)=>b.from==="x").videoContinuation,true);
    assert.throws(()=>folderContinuityDraft(snapshot,"ep",batchContinuityOps([{from:"x",to:"z",enabled:false}],"tail-frame")),/相邻/);
});

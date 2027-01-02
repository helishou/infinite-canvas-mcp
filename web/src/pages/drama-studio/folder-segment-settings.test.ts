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

test("mixed batch preserves unchanged edge evidence and replay is byte-identical; missing edge is not a cut",()=>{
    const ops=batchContinuityOps([{from:"x",to:"y",enabled:true},{from:"y",to:"z",enabled:false}],"tail-frame");
    const draft=folderContinuityDraft(snapshot,"ep",ops),next=JSON.parse(draft.text);
    assert.deepEqual(next.boundaries.find((b:any)=>b.from==="x"),manifest.boundaries[0]);
    assert.equal(next.boundaries.find((b:any)=>b.from==="z"),undefined);
    assert.equal(next.boundaries.find((b:any)=>b.from==="y").tailFrame,true);
    const replay={...snapshot,files:[{...snapshot.files[0],text:draft.text}]} as FolderSnapshot;
    assert.equal(folderContinuityDraft(replay,"ep",ops).text,draft.text);
    const absent={...snapshot,files:[{...snapshot.files[0],text:JSON.stringify({...manifest,boundaries:[]})}]} as FolderSnapshot;
    const cut=folderContinuityDraft(absent,"ep",batchContinuityOps([{from:"x",to:"y",enabled:false}],"off"));
    assert.equal(JSON.parse(cut.text).boundaries[0].tailFrame,false);
    assert.notEqual(cut.text,cut.baseline);
});

test("mixed batch keeps the frozen input and selected take of an unchanged consumer",async t=>{
    const fs=await import("node:fs"),os=await import("node:os"),path=await import("node:path");
    const {randomUUID}=await import("node:crypto");
    const {initFolderProject,readFolderProject,hashFolderFile}=await import("@basketikun/canvas-agent/drama/folder-project");
    const {folderClipInput,folderExecutionHash,appendFolderHistory,readFolderHistory}=await import("@basketikun/canvas-agent/drama/folder-execution");
    const {applyFolderEditPlan,buildFolderEditPlan}=await import("@basketikun/canvas-agent/drama/folder-transactions");
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"continuity-edit-proof-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const dir=path.join(root,"project");initFolderProject(dir,{id:"work",title:"Test"});
    const put=(file:string,value:unknown)=>{const absolute=path.join(dir,file);fs.mkdirSync(path.dirname(absolute),{recursive:true});fs.writeFileSync(absolute,typeof value==="string"?value:JSON.stringify(value));};
    const ep="episodes/ep",file=ep+"/episode.json";
    put("project.json",{formatVersion:1,id:"work",title:"Test",episodes:["ep"]});
    put(file,{id:"ep",title:"Episode",scenes:["sc"],boundaries:manifest.boundaries});
    put(ep+"/script.md","Original");
    put(ep+"/scenes/sc.json",{id:"sc",shots:["x","y","z"].map(id=>({id:"s"+id,duration:4,characters:[]})),clips:["x","y","z"].map(id=>({id,shotIds:["s"+id]}))});
    for(const id of ["x","y","z"])put(ep+"/prompts/"+id+".md","Prompt "+id);
    const takeId=randomUUID(),media="media/videos/selected.mp4";put(media,"original media");
    put(ep+"/selections.json",{y:{takeId,file:media,sha256:hashFolderFile(dir,media)}});
    const before=readFolderProject(dir),basis=folderExecutionHash(folderClipInput(before,"ep","y")),other=folderExecutionHash(folderClipInput(before,"ep","z"));
    appendFolderHistory(before,{version:1,kind:"take",id:takeId,projectId:"work",episodeId:"ep",clipId:"y",createdAt:"2026-01-01",file:media,sha256:hashFolderFile(dir,media),source:"local",legacy:{type:"selected",folderBasis:basis}});
    const makeSnapshot=()=>{const live=readFolderProject(dir);return {episodes:live.episodes,files:[{file,text:fs.readFileSync(path.join(dir,file),"utf8"),sha256:live.inputHashes[file]}]} as unknown as FolderSnapshot;};
    const ops=batchContinuityOps([{from:"x",to:"y",enabled:true},{from:"y",to:"z",enabled:false}],"tail-frame");
    const draft=folderContinuityDraft(makeSnapshot(),"ep",ops);
    const receipt=applyFolderEditPlan(dir,buildFolderEditPlan(before.inputHashes,[{path:file,after:draft.text}]));
    assert.equal(receipt.writes,1);assert.equal(receipt.mediaSubmitted,false);
    const after=readFolderProject(dir);
    assert.equal(folderExecutionHash(folderClipInput(after,"ep","y")),basis);
    assert.notEqual(folderExecutionHash(folderClipInput(after,"ep","z")),other);
    assert.deepEqual(after.episodes.ep.selections,before.episodes.ep.selections);
    assert.equal(readFolderHistory(after,"ep","y").takes.find(t=>t.id===takeId)?.legacy?.folderBasis,basis);
    assert.equal(folderContinuityDraft(makeSnapshot(),"ep",ops).text,draft.text);
});

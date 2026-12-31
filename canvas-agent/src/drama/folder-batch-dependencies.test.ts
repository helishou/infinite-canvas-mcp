import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { folderGeneratePlan } from "./folder-generate-plan.js";
import { initFolderProject, readFolderProject, hashFolderFile } from "./folder-project.js";
import { appendFolderHistory, folderClipInput, folderExecutionHash, type FolderTake, type FolderAttempt } from "./folder-execution.js";
import { assertFolderContinuityExecutable } from "./folder-continuity.js";

function fixture(t:test.TestContext,count=100){
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-dependencies-"));
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const root=path.join(temp,"独立工程 [100 段]");
    initFolderProject(root,{id:"project",title:"batch"});
    const put=(file:string,content:unknown)=>{
        const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,typeof content==="string"?content:JSON.stringify(content));
    };
    const ids=Array.from({length:count},(_,i)=>"clip-"+(i+1));
    const manifest={id:"ep",title:"Episode",scenes:["scene"],boundaries:[
        {from:"clip-1",to:"clip-2",tailFrame:true,motionContext:false,reason:"Continue"},
        {from:"clip-2",to:"clip-3",tailFrame:false,motionContext:true,reason:"Motion context"},
        {from:"clip-3",to:"clip-4",tailFrame:false,motionContext:false,reason:"Cut"},
        {from:"clip-5",to:"clip-7",tailFrame:true,motionContext:false,reason:"Invalid jump"},
    ]};
    put("project.json",{formatVersion:1,id:"project",title:"batch",episodes:["ep"]});
    put("episodes/ep/episode.json",manifest);put("episodes/ep/script.md","Story");
    put("episodes/ep/scenes/scene.json",{id:"scene",shots:ids.map(id=>({id:"shot-"+id,duration:5,characters:[]})),
        clips:ids.map(id=>({id,shotIds:["shot-"+id]}))});
    for(const id of ids)put("episodes/ep/prompts/"+id+".md","Prompt "+id);
    put("episodes/ep/prompts/clip-5.md","<Picture 99>");
    put("episodes/ep/selections.json",{});
    return {root,put,ids,manifest,read:()=>readFolderProject(root,{includeSourceFiles:true})};
}

test("100-clip offline plan isolates invalid dependencies and failed inputs, groups all other targets within 64 request cap",t=>{
    const f=fixture(t);
    const original=globalThis.fetch;
    let calls=0;
    globalThis.fetch=(async()=>{calls++;throw Error("No network allowed");}) as typeof fetch;
    try{
        const first=folderGeneratePlan(f.read(),"ep");
        const replay=folderGeneratePlan(f.read(),"ep");
        assert.deepEqual(first,replay);
        assert.equal(first.counts.total,100);
        assert.equal(first.counts.submit,96);
        assert.equal(first.counts.waitingTailframe,1);
        assert.equal(first.counts.blocked,2);
        assert.equal(first.counts.missingReference,1);
        assert.equal(first.mediaSubmitted,false);
        assert.equal(calls,0);
        assert.deepEqual(first.previewGroups.map(group=>group.length),[64,32]);
        assert.deepEqual(first.previewGroups.flat(),first.submitClipIds);
        assert.equal(new Set(first.previewGroups.flat()).size,96);
        assert.deepEqual(first.rows.filter(r=>r.category!=="submit").map(r=>r.clipId),["clip-2","clip-3","clip-5","clip-7"]);
        assert.equal(first.rows[1].dependency?.predecessorClipId,"clip-1");
        assert.equal(first.rows[1].dependency?.predecessorInPlan,true);
        assert.equal(first.rows[1].dependency?.selectionEvidence,"missing-selection");
        assert.equal(first.rows[2].dependency?.mode,"motion-context");
        assert.equal(first.rows[6].dependency?.status,"invalid-boundary");
        const subset=folderGeneratePlan(f.read(),"ep",["clip-2","clip-100"]);
        assert.equal(subset.rows[0].dependency?.predecessorInPlan,false);
        assert.deepEqual(subset.previewGroups,[["clip-100"]]);
        assert.throws(()=>assertFolderContinuityExecutable(f.read(),"ep","clip-2"),/FOLDER_CONTINUITY_REVIEW_REQUIRED/);
        assert.doesNotThrow(()=>assertFolderContinuityExecutable(f.read(),"ep","clip-100"));
    } finally{globalThis.fetch=original;}
});

test("dependency evidence distinguishes exact current selected receipt, outdated input, missing provenance and wrong selected file",t=>{
    const f=fixture(t,7),clipId="clip-1";
    const file="media/videos/take.mp4",otherFile="media/videos/other.mp4";
    f.put(file,"fake archived video");
    f.put(otherFile,"fake archived video"); // identical bytes, different formal location
    const sha256=hashFolderFile(f.root,file),takeId=randomUUID();
    const p=f.read(),clip=folderClipInput(p,"ep",clipId);
    const input={clip,model:"model",workflowRevision:"v1:"+"a".repeat(64),engineModel:"engine",channelId:"channel",routeHash:"b".repeat(64)};
    const inputHash=folderExecutionHash(input),taskId="folder-video-"+"c".repeat(64);
    const attempt:FolderAttempt={version:1,kind:"attempt",id:takeId,projectId:"project",scope:"d".repeat(64),
        createdAt:"2026-01-01T00:00:00Z",taskId,input,inputHash};
    const take:FolderTake={version:1,kind:"take",id:takeId,projectId:"project",episodeId:"ep",clipId,
        createdAt:attempt.createdAt,file,sha256,source:"execution",taskId,attemptId:takeId,inputHash,engineTaskId:"engine-original",requestId:"request-original",actualReferences:[]};
    appendFolderHistory(p,attempt);appendFolderHistory(p,take);
    const select=(selection:unknown)=>f.put("episodes/ep/selections.json",{[clipId]:selection});
    const plan=()=>folderGeneratePlan(f.read(),"ep",["clip-1","clip-2"]);
    select({file,sha256});
    assert.equal(plan().rows[1].dependency?.selectionEvidence,"missing-execution-receipt");
    select({file:otherFile,sha256,takeId});
    assert.equal(plan().rows[1].dependency?.selectionEvidence,"selection-evidence-mismatch");
    assert.notEqual(plan().rows[0].category,"reusable");
    select({file,sha256,takeId});
    assert.equal(plan().rows[0].category,"reusable");
    const current=plan().rows[1];
    assert.equal(current.dependency?.selectionEvidence,"portable-receipt-current");
    assert.equal(current.dependency?.predecessorTakeId,takeId);
    assert.equal(current.category,"waiting-tailframe");
    assert.match(current.reason!,/verified context artifact and fixed workflow transport/);
    f.put("episodes/ep/prompts/clip-1.md","New production input");
    assert.equal(plan().rows[1].dependency?.selectionEvidence,"source-input-changed");
    assert.equal(plan().rows[1].category,"waiting-tailframe");
});

test("100-clip plan reuses one reference projection and preserves exact per-clip input digests",t=>{
    const f=fixture(t),project=f.read();
    const scene=project.episodes.ep.sceneRecords.scene;
    let projectionVisits=0;
    // resolveFolderReferences walks each scene's shot array once for every
    // full projection. Counting this actual array operation avoids wall-clock
    // assumptions while still using the real resolver and compiler.
    const shots=scene.shots;
    const originalMap=shots.map.bind(shots);
    Object.defineProperty(shots,"map",{value:(...args:Parameters<typeof shots.map>)=>{
        projectionVisits++;
        return originalMap(...args);
    }});
    const before=performance.now(),hashes=new Map<string,string>();
    for(const clipId of f.ids){
        try{hashes.set(clipId,folderExecutionHash(folderClipInput(project,"ep",clipId)));}catch{/* same invalid Picture as the batch plan */}
    }
    const baselineMs=performance.now()-before;
    assert.equal(projectionVisits,100);
    projectionVisits=0;
    const start=performance.now(),plan=folderGeneratePlan(project,"ep");
    const planMs=performance.now()-start;
    assert.equal(projectionVisits,1);
    for(const row of plan.rows)assert.equal(row.inputHash,hashes.get(row.clipId),row.clipId);
    assert.equal(plan.mediaSubmitted,false);
    t.diagnostic("Measured same 100-clip fixture, baseline independent compilations "+baselineMs.toFixed(2)+"ms / batch plan "+planMs.toFixed(2)+"ms; full resolver passes 100 → 1 (99% fewer)");
});

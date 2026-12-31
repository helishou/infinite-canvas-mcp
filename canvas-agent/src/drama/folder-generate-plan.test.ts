import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { runCanvasCli } from "../canvas-cli.js";
import { appendFolderHistory, folderClipInput, folderExecutionHash, type FolderAttempt } from "./folder-execution.js";
import { readFolderProject } from "./folder-project.js";

const sha=(value:string)=>createHash("sha256").update(value).digest("hex");

function fixture(t:any) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-generate-plan-")),root=path.join(temp,"project");
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const put=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const imgBytes="image-bytes",imgHash=sha(imgBytes),img=imgHash+".webp";
    const videoBytes="video-bytes",videoHash=sha(videoBytes),video=videoHash+".mp4";
    put("story/README.md","# Story\n");
    put("assets/props/.keep","");
    put("project.json",{formatVersion:2,id:"demo",title:"Demo",episodes:["ep"]});
    put("assets/characters/hero/asset.json",{id:"hero",name:"Hero",kind:"character",defaultLook:"day",looks:{day:{portrait:img}}});
    put("assets/characters/hero/"+img,imgBytes);
    put("assets/scenes/room/asset.json",{id:"room",name:"Room",kind:"scene",defaultLook:"main",looks:{main:{main:img}}});
    put("assets/scenes/room/"+img,imgBytes);
    put("episodes/ep/script.md","# Script\n");
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["s1"],defaults:{cast:{}},boundaries:[
        {from:"c1",to:"c2",tailFrame:true,motionContext:false,reason:"continuation"}]});
    put("episodes/ep/scenes/s1.json",{id:"s1",clips:[{id:"c1",shotIds:["sh1"]},{id:"c2",shotIds:["sh2"]}],
        shots:[
            {id:"sh1",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"visible"}]},
            {id:"sh2",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"visible"}]}]});
    put("episodes/ep/prompts/c1.md","{{character:hero.identity}} 在 {{scene:room.environment}}");
    put("episodes/ep/prompts/c2.md","{{character:hero.identity}} 继续");
    put("episodes/ep/selections.json",{});
    const cli=async(args:string[])=>runCanvasCli(args) as Promise<any>;
    return {root,put,cli,img,imgHash,video,videoBytes,videoHash};
}

test("generate plan classifies submit, tailframe waiting, reusable, outdated and missing references offline",async t=>{
    const f=fixture(t);
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=(async()=>{requests++;throw Error("stop after routing");}) as any;
    t.after(()=>{globalThis.fetch=oldFetch;});
    let plan=await f.cli(["generate","plan",f.root,"--episode","ep"]);
    assert.equal(plan.mediaSubmitted,false);
    assert.equal(requests,0);
    assert.equal(plan.counts.total,2);
    assert.equal(plan.counts.submit,1);
    assert.equal(plan.counts.waitingTailframe,1);
    assert.equal(plan.rows[0].category,"submit");
    assert.equal(plan.rows[1].category,"waiting-tailframe");

    const clip=folderClipInput(readFolderProject(f.root,{includeSourceFiles:true}),"ep","c1");
    const input={clip,model:"ch::fixed",engineModel:"fixed",channelId:"ch",routeHash:"9".repeat(64),workflowRevision:"v1:"+"a".repeat(64)};
    const inputHash=folderExecutionHash(input);
    const attemptId="11111111-1111-4111-8111-111111111111",taskId="folder-video-"+"b".repeat(64);
    const attempt:FolderAttempt={version:1,kind:"attempt",id:attemptId,projectId:"demo",scope:"a".repeat(64),taskId,
        createdAt:"2026-01-01T00:00:00Z",inputHash,input};
    const take={version:1 as const,kind:"take" as const,id:attemptId,projectId:"demo",episodeId:"ep",clipId:"c1",
        createdAt:"2026-01-01T00:00:00Z",file:"media/videos/"+f.video,sha256:f.videoHash,source:"execution" as const,
        taskId,attemptId,inputHash,engineTaskId:"engine-1",requestId:"req-1",actualReferences:[{sha256:f.imgHash,slot:"Picture 1"}]};
    const p=readFolderProject(f.root,{includeSourceFiles:true});
    fs.mkdirSync(path.join(f.root,".canvas","history"),{recursive:true});
    appendFolderHistory(p,attempt);appendFolderHistory(p,take);
    f.put("media/videos/"+f.video,f.videoBytes);
    f.put("episodes/ep/selections.json",{c1:{file:"media/videos/"+f.video,sha256:f.videoHash,takeId:attemptId}});
    plan=await f.cli(["generate","plan",f.root,"--episode","ep"]);
    assert.equal(plan.counts.reusable,1);
    assert.equal(plan.counts.submit,0);
    assert.equal(plan.rows[0].selectedTakeId,attemptId);

    f.put("episodes/ep/prompts/c1.md","{{character:hero.identity}} 精修后正文");
    plan=await f.cli(["generate","plan",f.root,"--episode","ep"]);
    assert.equal(plan.counts.reusable,0);
    assert.equal(plan.counts.submit,1);
    assert.match(plan.rows[0].reason,/输入已变化/);

    fs.unlinkSync(path.join(f.root,"assets/characters/hero/"+f.img));
    await assert.rejects(f.cli(["generate","plan",f.root,"--episode","ep"]),/Required file or directory is missing/);
    const doctor=await f.cli(["project","doctor",f.root]);
    assert.ok(doctor.summary.missingAsset>=1);
    assert.equal(requests,0);
});

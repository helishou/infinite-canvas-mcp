import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { runCanvasCli } from "../canvas-cli.js";

const sha=(value:string)=>createHash("sha256").update(value).digest("hex");

function fixture(t:any) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-doctor-")),root=path.join(temp,"project");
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
    put("assets/characters/hero/asset.json",{id:"hero",name:"Hero",kind:"character",defaultLook:"day",
        looks:{day:{portrait:img}}});
    put("assets/characters/hero/"+img,imgBytes);
    put("assets/scenes/room/asset.json",{id:"room",name:"Room",kind:"scene",defaultLook:"main",
        looks:{main:{main:img}}});
    put("assets/scenes/room/"+img,imgBytes);
    put("episodes/ep/script.md","# Script\n");
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["s1"],defaults:{cast:{}},boundaries:[]});
    put("episodes/ep/scenes/s1.json",{id:"s1",clips:[{id:"c1",shotIds:["sh1"]}],
        shots:[{id:"sh1",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"visible"}]}]});
    put("episodes/ep/prompts/c1.md","{{character:hero.identity}} 在 {{scene:room.environment}}");
    put("episodes/ep/selections.json",{c1:{file:"media/videos/"+video,sha256:videoHash}});
    put("media/videos/"+video,videoBytes);
    const cli=async(args:string[])=>runCanvasCli(args) as Promise<any>;
    return {root,put,cli,img,video};
}

test("doctor reports all checks passing on a healthy folder project",async t=>{
    const f=fixture(t),report=await f.cli(["project","doctor",f.root]);
    assert.equal(report.ok,true);
    assert.equal(report.checks.length,6);
    assert.deepEqual(report.findings,[]);
    assert.equal(report.summary.passedChecks,6);
    assert.equal(report.mediaSubmitted,false);
});

test("doctor classifies missing asset, stale selection and pending transaction without mutating sources",async t=>{
    const f=fixture(t);
    const plan=await f.cli(["edit","preview",f.root,"--plan",(()=>{
        const file=path.join(f.root,"..","changes.json");
        fs.writeFileSync(file,JSON.stringify({version:1,operations:[{type:"set_clip_prompt",episodeId:"ep",clipId:"c1",prompt:"新正文"}]}));
        return file;
    })()]);
    fs.unlinkSync(path.join(f.root,"media/videos",f.video));
    const journal=path.join(f.root,".canvas","transactions","journal-"+plan.plan.id+".json");
    fs.mkdirSync(path.dirname(journal),{recursive:true});
    fs.writeFileSync(journal,JSON.stringify({version:1,planId:plan.plan.id,projectId:"demo",
        changes:plan.plan.changes.map((c:any)=>({path:c.path,beforeSha256:c.beforeSha256,afterSha256:sha(c.after)})),
        completed:[],createdAt:new Date().toISOString()}));
    const report=await f.cli(["project","doctor",f.root]);
    assert.equal(report.ok,false);
    const codes=report.findings.map((x:any)=>x.code);
    assert.ok(codes.includes("MISSING_FILE"));
    assert.ok(codes.includes("PENDING_TRANSACTION"));
    assert.ok(report.summary.deterministicFix>=1);
    assert.ok(report.summary.missingAsset>=1);
    assert.equal(fs.existsSync(path.join(f.root,"episodes/ep/prompts/c1.md")),true);
});

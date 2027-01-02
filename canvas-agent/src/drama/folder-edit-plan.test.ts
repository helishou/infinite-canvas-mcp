import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCanvasCli } from "../canvas-cli.js";
import { createHash } from "node:crypto";

function setup(t:any) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-edit-plan-")),root=path.join(temp,"project");
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const put=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const cli=(args:string[])=>runCanvasCli(args) as Promise<any>;
    const planFile=path.join(temp,"changes.json"),previewFile=path.join(temp,"preview.json");
    const writePlan=(spec:unknown)=>fs.writeFileSync(planFile,JSON.stringify(spec,null,2));
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=async()=>{requests++;throw Error("Backend must not be contacted");};
    t.after(()=>{globalThis.fetch=oldFetch;});
    return {root,temp,put,cli,planFile,previewFile,writePlan,requests:()=>requests};
}

async function baseProject(ctx:ReturnType<typeof setup>) {
    const {root,put,cli}=ctx;
    await cli(["project","init",root,"--title","批量工程","--id","show"]);
    put("project.json",{formatVersion:1,id:"show",title:"批量工程",episodes:["ep1","ep2"]});
    put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"主角",defaultLook:"day",looks:{day:{portrait:"day.png"},night:{portrait:"night.png"},pinned:{portrait:"pinned.png"}}});
    for(const f of ["day","night","pinned"])put("assets/characters/hero/"+f+".png","hero "+f);
    put("assets/scenes/room/asset.json",{id:"room",kind:"scene",name:"房间",defaultLook:"main",looks:{main:{main:"room.png"}}});
    put("assets/scenes/room/room.png","room");
    put("assets/scenes/hall/asset.json",{id:"hall",kind:"scene",name:"大厅",defaultLook:"main",looks:{main:{main:"hall.png"}}});
    put("assets/scenes/hall/hall.png","hall");
    for(const [ep,title] of [["ep1","第一集"],["ep2","第二集"]]){
        put("episodes/"+ep+"/episode.json",{id:ep,title,scenes:["s1","s2"]});
        put("episodes/"+ep+"/script.md","原文");
        for(const [scene,asset] of [["s1","room"],["s2","hall"]]){
            put("episodes/"+ep+"/scenes/"+scene+".json",{id:scene,shots:[
                {id:ep+"-"+scene+"-a",duration:4,scene:{assetId:asset},characters:[{assetId:"hero",presentation:"visible"}]},
                {id:ep+"-"+scene+"-b",duration:4,scene:{assetId:asset},characters:[{assetId:"hero",presentation:"offscreen"}]},
            ],clips:[{id:scene+"-a",shotIds:[ep+"-"+scene+"-a"]},{id:scene+"-b",shotIds:[ep+"-"+scene+"-b"]}]});
            for(const suffix of ["a","b"])put("episodes/"+ep+"/prompts/"+scene+"-"+suffix+".md","{{character:hero.identity}} 在 {{scene:"+asset+".environment}}");
        }
        put("episodes/"+ep+"/selections.json",{["s1-a"]:{file:"media/videos/"+ep+".mp4"}});
        put("media/videos/"+ep+".mp4","video "+ep);
    }
}

test("multi-file edit preview/apply/verify changes prompts across clips and preserves selections",async t=>{
    const ctx=setup(t);await baseProject(ctx);
    ctx.writePlan({version:1,operations:[
        {type:"set_clip_prompt",episodeId:"ep1",clipId:"s1-a",prompt:"{{character:hero.identity}} 新正文一"},
        {type:"set_clip_prompt",episodeId:"ep1",clipId:"s2-a",prompt:"{{character:hero.identity}} 新正文二"},
        {type:"set_clip_prompt",episodeId:"ep2",clipId:"s1-a",prompt:"{{character:hero.identity}} 新正文三"},
    ]});
    const preview=await ctx.cli(["edit","preview",ctx.root,"--plan",ctx.planFile]);
    assert.equal(preview.impact.fileCount,3);
    assert.equal(preview.impact.clipCount,3);
    assert.equal(preview.impact.retainedSelections,2);
    assert.equal(preview.mediaSubmitted,false);
    fs.writeFileSync(ctx.previewFile,JSON.stringify(preview));

    const applied=await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"]);
    assert.equal(applied.status,"applied");
    assert.equal(applied.writes,3);
    assert.match(fs.readFileSync(path.join(ctx.root,"episodes/ep1/prompts/s1-a.md"),"utf8"),/新正文一/);
    assert.match(fs.readFileSync(path.join(ctx.root,"episodes/ep2/prompts/s1-a.md"),"utf8"),/新正文三/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.root,"episodes/ep1/selections.json"),"utf8"))["s1-a"].file,"media/videos/ep1.mp4");
    assert.deepEqual((await ctx.cli(["edit","verify",ctx.root,"--receipt",applied.receiptPath])).diverged,[]);
    assert.equal((await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"])).status,"already-applied");
    assert.equal(ctx.requests(),0);
});

test("default look update preserves pinned look, offscreen and unrelated clips; stale plan is rejected",async t=>{
    const ctx=setup(t);await baseProject(ctx);
    const scene=JSON.parse(fs.readFileSync(path.join(ctx.root,"episodes/ep1/scenes/s1.json"),"utf8"));
    scene.shots[0].characters[0].lookId="pinned";
    fs.writeFileSync(path.join(ctx.root,"episodes/ep1/scenes/s1.json"),JSON.stringify(scene,null,2));
    ctx.writePlan({version:1,operations:[{type:"set_character_default_look",characterId:"hero",lookId:"night"}]});
    const preview=await ctx.cli(["edit","preview",ctx.root,"--plan",ctx.planFile]);
    assert.equal(preview.impact.fileCount,1);
    assert.ok(preview.impact.preservedPinned>=1);
    assert.ok(preview.impact.preservedOffscreen>=4);
    assert.equal(preview.impact.retainedSelections,1);
    fs.writeFileSync(ctx.previewFile,JSON.stringify(preview));
    const applied=await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"]);
    assert.equal(applied.writes,1);
    const pinned=await ctx.cli(["refs","explain",ctx.root,"--episode","ep1","--clip","s1-a"]);
    assert.equal(pinned.pictures[1].lookId,"pinned","explicit pinned look must not change");
    const inherited=await ctx.cli(["refs","explain",ctx.root,"--episode","ep2","--clip","s2-a"]);
    assert.equal(inherited.pictures[1].lookId,"night","inherited default look must update");
    const offscreen=await ctx.cli(["project","inspect",ctx.root,"--asset","hero"]);
    assert.equal(offscreen.offscreenOnlyClips,4);
    assert.equal((await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"])).status,"already-applied");
    ctx.put("episodes/ep2/script.md","后续编辑");
    await assert.rejects(ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"]),/stale|does not match/);
    assert.equal(ctx.requests(),0);
});

test("scene environment batch spans multiple scene files without touching character references",async t=>{
    const ctx=setup(t);await baseProject(ctx);
    ctx.writePlan({version:1,operations:[{type:"set_scene_environment",sceneId:"room",assetId:"hall"}]});
    const preview=await ctx.cli(["edit","preview",ctx.root,"--plan",ctx.planFile]);
    assert.equal(preview.impact.fileCount,2);
    assert.equal(preview.impact.clipCount,4);
    fs.writeFileSync(ctx.previewFile,JSON.stringify(preview));
    assert.equal((await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"])).writes,2);
    const explain=await ctx.cli(["refs","explain",ctx.root,"--episode","ep1","--clip","s1-a"]);
    assert.equal(explain.pictures[0].assetId,"hall");
    assert.equal(explain.pictures[1].assetId,"hero");
    assert.equal(ctx.requests(),0);
});

test("interrupted multi-file transaction resumes from journal without partial state",async t=>{
    const ctx=setup(t);await baseProject(ctx);
    ctx.writePlan({version:1,operations:[
        {type:"set_clip_prompt",episodeId:"ep1",clipId:"s1-a",prompt:"{{character:hero.identity}} 恢复一"},
        {type:"set_clip_prompt",episodeId:"ep2",clipId:"s1-a",prompt:"{{character:hero.identity}} 恢复二"},
    ]});
    const preview=await ctx.cli(["edit","preview",ctx.root,"--plan",ctx.planFile]);
    fs.writeFileSync(ctx.previewFile,JSON.stringify(preview));
    const first=preview.plan.changes[0],second=preview.plan.changes[1];
    fs.writeFileSync(path.join(ctx.root,first.path),first.after);
    const journal={version:1,planId:preview.plan.id,projectId:"show",
        changes:preview.plan.changes.map((c:any)=>({path:c.path,beforeSha256:c.beforeSha256,afterSha256:createHash("sha256").update(c.after).digest("hex")})),
        completed:[first.path],createdAt:new Date().toISOString()};
    fs.writeFileSync(path.join(ctx.root,".canvas/transactions","journal-"+preview.plan.id+".json"),JSON.stringify(journal));
    const resumed=await ctx.cli(["edit","apply",ctx.root,"--plan",ctx.previewFile,"--edit-only"]);
    assert.equal(resumed.writes,1);
    assert.equal(resumed.status,"applied");
    assert.match(fs.readFileSync(path.join(ctx.root,second.path),"utf8"),/恢复二/);
    assert.equal(fs.existsSync(path.join(ctx.root,".canvas/transactions","journal-"+preview.plan.id+".json")),false);
    assert.deepEqual((await ctx.cli(["edit","verify",ctx.root])).diverged,[]);
    assert.equal(ctx.requests(),0);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCanvasCli } from "../canvas-cli.js";

function fixture(t:any) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-ref-control-")),root=path.join(temp,"project");
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const put=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const cli=(args:string[])=>runCanvasCli(args) as Promise<any>;
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=async()=>{requests++;throw Error("Backend must not be contacted");};
    t.after(()=>{globalThis.fetch=oldFetch;});
    return {root,temp,put,cli,requests:()=>requests};
}

test("pin/inherit preserve explicit look across prose edits and compare explains exclusions",async t=>{
    const ctx=fixture(t),{root,put,cli}=ctx;
    await cli(["project","init",root,"--title","引用治理","--id","show"]);
    put("project.json",{formatVersion:1,id:"show",title:"引用治理",episodes:["ep"]});
    put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"主角",defaultLook:"day",looks:{
        day:{portrait:"day.png"},night:{portrait:"night.png"},battle:{portrait:"battle.png"}}});
    for(const f of ["day","night","battle"])put("assets/characters/hero/"+f+".png","hero "+f);
    put("assets/scenes/room/asset.json",{id:"room",kind:"scene",name:"房间",defaultLook:"main",looks:{main:{main:"room.png"}}});
    put("assets/scenes/room/room.png","room");
    put("episodes/ep/episode.json",{id:"ep",title:"第一集",scenes:["s1"]});
    put("episodes/ep/script.md","原文");
    put("episodes/ep/scenes/s1.json",{id:"s1",shots:[
        {id:"shot1",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"visible"}]},
        {id:"shot2",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"offscreen"}]},
    ],clips:[{id:"c1",shotIds:["shot1"]},{id:"c2",shotIds:["shot2"]}]});
    put("episodes/ep/prompts/c1.md","{{character:hero.identity}} 在 {{scene:room.environment}}");
    put("episodes/ep/prompts/c2.md","画外音");
    put("episodes/ep/selections.json",{c1:{file:"media/videos/one.mp4"}});
    put("media/videos/one.mp4","video");

    const beforeExplain=await cli(["refs","explain",root,"--episode","ep","--clip","c1"]);
    assert.equal(beforeExplain.pictures[1].authority[0],"asset");

    const pin=await cli(["refs","pin",root,"--episode","ep","--clip","c1","--asset","hero","--look","battle"]);
    assert.equal(pin.changed,true);
    const pinFile=path.join(ctx.temp,"pin.json");
    fs.writeFileSync(pinFile,JSON.stringify(pin));
    assert.equal((await cli(["refs","pin-apply",root,"--plan",pinFile,"--edit-only"])).writes,1);
    const pinnedExplain=await cli(["refs","explain",root,"--episode","ep","--clip","c1"]);
    assert.equal(pinnedExplain.pictures[1].lookId,"battle");
    assert.equal(pinnedExplain.pictures[1].authority[0],"clip");
    assert.equal((await cli(["refs","explain",root,"--episode","ep","--clip","c2"])).offscreen[0],"hero");
    assert.equal((await cli(["refs","explain",root,"--episode","ep","--clip","c2"])).pictures.length,1,"offscreen must not bind character picture");

    const compare=await cli(["refs","compare",root,"--asset","hero","--look","night"]);
    assert.equal(compare.changed.length,0,"pinned Clip must be preserved");
    assert.equal(compare.unchanged.some((row:any)=>row.clipId==="c1"&&row.reason==="overridden"),true);
    assert.equal(compare.unchanged.some((row:any)=>row.clipId==="c2"&&row.reason==="offscreen"),true);

    // Pure prose edit must not disturb the pin or the selected media.
    put("episodes/ep/prompts/c1.md","{{character:hero.identity}} 望向窗外，在 {{scene:room.environment}}");
    assert.equal((await cli(["project","validate",root,"--offline"])).valid,true);
    const afterProse=await cli(["refs","explain",root,"--episode","ep","--clip","c1"]);
    assert.equal(afterProse.pictures[1].lookId,"battle");
    assert.equal(afterProse.pictures[1].sha256,pinnedExplain.pictures[1].sha256);
    assert.equal(fs.readFileSync(path.join(root,"media/videos/one.mp4"),"utf8"),"video");

    const inherit=await cli(["refs","inherit",root,"--episode","ep","--clip","c1","--asset","hero"]);
    const inheritFile=path.join(ctx.temp,"inherit.json");
    fs.writeFileSync(inheritFile,JSON.stringify(inherit));
    assert.equal((await cli(["refs","inherit-apply",root,"--plan",inheritFile,"--edit-only"])).writes,1);
    const inherited=await cli(["refs","explain",root,"--episode","ep","--clip","c1"]);
    assert.equal(inherited.pictures[1].lookId,"day");
    assert.equal(inherited.pictures[1].authority[0],"asset");
    assert.equal(ctx.requests(),0);
});

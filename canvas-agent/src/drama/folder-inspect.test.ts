import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCanvasCli } from "../canvas-cli.js";

function fixture(t:any) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-inspect-")),root=path.join(temp,"project");
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const put=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const cli=(args:string[])=>runCanvasCli(args) as Promise<any>;
    return {root,put,cli};
}

test("project inspect derives episode, asset and issue summaries offline; explain shows picture authority",async t=>{
    const {root,put,cli}=fixture(t);
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=async()=>{requests++;throw Error("Backend must not be contacted");};
    t.after(()=>{globalThis.fetch=oldFetch;});
    await cli(["project","init",root,"--title","离线作品","--id","show"]);
    const agents=fs.readFileSync(path.join(root,"AGENTS.md"),"utf8");
    assert.match(agents,/project inspect DIR/);
    assert.ok(!agents.includes(root));
    put("project.json",{formatVersion:1,id:"show",title:"离线作品",episodes:["ep"]});
    put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"主角",defaultLook:"day",looks:{day:{portrait:"day.png"}}});
    put("assets/characters/hero/day.png","hero");
    put("assets/scenes/room/asset.json",{id:"room",kind:"scene",name:"房间",defaultLook:"main",looks:{main:{main:"room.png"}}});
    put("assets/scenes/room/room.png","room");
    put("episodes/ep/episode.json",{id:"ep",title:"第一集",scenes:["s1"]});
    put("episodes/ep/script.md","原文");
    put("episodes/ep/scenes/s1.json",{id:"s1",shots:[
        {id:"shot1",duration:4,scene:{assetId:"room",lookId:"main"},characters:[{assetId:"hero",presentation:"visible"}]},
        {id:"shot2",duration:4,scene:{assetId:"room"},characters:[{assetId:"hero",presentation:"offscreen"}]},
    ],clips:[{id:"clip1",shotIds:["shot1"]},{id:"clip2",shotIds:["shot2"]}]});
    put("episodes/ep/prompts/clip1.md","{{character:hero.identity}} 站在 {{scene:room.environment}}");
    put("episodes/ep/prompts/clip2.md","画外音");
    put("episodes/ep/selections.json",{clip1:{file:"media/videos/one.mp4"}});
    put("media/videos/one.mp4","video");

    const summary=await cli(["project","inspect",root]);
    assert.equal(summary.projectMode,"folder");
    assert.equal(summary.assets.total,2);
    assert.deepEqual(summary.episodes,[{id:"ep",title:"第一集",clips:2,scenes:1,selections:1}]);
    assert.equal(summary.issues.referenceIssueCount,0);
    assert.equal(summary.mediaSubmitted,false);

    const episode=await cli(["project","inspect",root,"--episode","ep"]);
    assert.equal(episode.episode.clips,2);
    assert.equal(episode.episode.shots,2);
    assert.equal(episode.episode.selections,1);
    assert.equal(episode.episode.clipList.length,2);

    const asset=await cli(["project","inspect",root,"--asset","hero"]);
    assert.equal(asset.visibleClips,1);
    assert.equal(asset.offscreenOnlyClips,1);
    assert.equal(asset.asset.looks[0].lookId,"day");

    const issues=await cli(["project","inspect",root,"--issues"]);
    assert.equal(issues.issues.referenceIssueCount,0);
    assert.equal(typeof issues.issues.promptReviewClipCount,"number");

    const explain=await cli(["refs","explain",root,"--episode","ep","--clip","clip1"]);
    assert.equal(explain.pictures.length,2);
    assert.equal(explain.pictures[0].kind,"scene");
    assert.equal(explain.pictures[0].authority[0],"shot");
    assert.equal(explain.pictures[1].assetId,"hero");
    assert.equal(explain.pictures[1].authority[0],"asset");
    assert.deepEqual(explain.offscreen,[]);
    assert.equal(explain.mediaSubmitted,false);
    assert.equal(requests,0);
});

test("database project inspect --drama is not captured by the offline folder route",async t=>{
    const oldFetch=globalThis.fetch;let calls:string[]=[];
    globalThis.fetch=async(input)=>{calls.push(String(input));throw Error("stop after routing");};
    t.after(()=>{globalThis.fetch=oldFetch;});
    await assert.rejects(runCanvasCli(["project","inspect","--drama","demo"]),/Backend GET \/drama\/projects\/demo/);
    assert.ok(calls.length>=1);
});

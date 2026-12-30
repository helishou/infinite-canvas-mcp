import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCanvasCli } from "../canvas-cli.js";
import { buildFolderEditPlan } from "./folder-transactions.js";

test("offline CLI edits existing folder repeatedly without Backend credentials or requests and preserves selection",async t=>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-cli-")),root=path.join(temp,"project");
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const cli=async(args:string[])=>runCanvasCli(args) as Promise<any>;
    const put=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const planPath=path.join(temp,"plan.json");
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=async()=>{requests++;throw Error("Backend must not be contacted");};
    t.after(()=>{globalThis.fetch=oldFetch;});
    await cli(["project","init",root,"--title","离线作品","--id","show"]);
    assert.equal((await cli(["project","validate",root,"--offline"])).valid,true);
    const character="assets/characters/hero/asset.json",base="episodes/stable-ep";
    put(character,{id:"hero",kind:"character",name:"Hero",defaultLook:"day",looks:{
        day:{portrait:"a.png"},night:{portrait:"b.png"},pinned:{portrait:"c.png"}
    }});
    for(const f of ["a","b","c"])put("assets/characters/hero/"+f+".png","mock image "+f);
    put("project.json",{formatVersion:1,id:"show",title:"离线作品",episodes:["stable-ep"]});
    put(base+"/episode.json",{id:"stable-ep",title:"第六集",scenes:["one"]});
    put(base+"/script.md","用户原文");
    const shots=Array.from({length:26},(_,i)=>({id:"s"+i,duration:4,characters:i===25?[]:[{assetId:"hero",presentation:i===24?"offscreen":"visible",...(i===23?{lookId:"pinned"}:{})}]}));
    put(base+"/scenes/one.json",{id:"one",shots,clips:shots.map((s,i)=>({id:"c"+i,shotIds:[s.id]}))});
    for(let i=0;i<26;i++)put(base+"/prompts/c"+i+".md",i<24?"{{character:hero.identity}} 看向镜头":"无主体画面");
    put("media/videos/current.mp4","old selection");
    put(base+"/selections.json",{c0:{file:"media/videos/current.mp4"}});
    const validate=()=>cli(["project","validate",root,"--offline"]);
    assert.equal((await validate()).clips,26);
    const preview=()=>cli(["refs","preview",root,"--asset","hero","--look","night"]);
    const plan=await preview();
    assert.equal(plan.affected.length,23);
    assert.equal(plan.plan.changes.length,1);
    const altered=structuredClone(plan);
    const change=altered.plan.changes[0],data=JSON.parse(change.after);data.name="unapproved additional edit";
    altered.plan=buildFolderEditPlan(altered.plan.inputs,[{path:change.path,after:JSON.stringify(data)}]);
    fs.writeFileSync(planPath,JSON.stringify(altered));
    const apply=()=>cli(["refs","apply",root,"--plan",planPath,"--edit-only"]);
    await assert.rejects(apply,/Folder inputs changed/);
    fs.writeFileSync(planPath,JSON.stringify(plan));
    assert.equal((await apply()).writes,1);
    assert.equal((await apply()).writes,0);
    assert.equal((await cli(["refs","compile",root,"--episode","stable-ep","--clip","c0"])).compiledPrompt,"<Picture 1> 看向镜头");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,character),"utf8")).defaultLook,"night");
    assert.equal(fs.readFileSync(path.join(root,"media/videos/current.mp4"),"utf8"),"old selection");
    put(base+"/script.md","离线再次编辑，无需重新checkout");
    put(base+"/prompts/c0.md","{{character:hero.identity}} 新动作");
    assert.equal((await validate()).valid,true);
    await assert.rejects(apply,/Folder inputs changed/);
    assert.equal(requests,0);
});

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

test("scene batch changes 23 clips in one authored scene file; scoped audit reports semantics without Backend calls",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"scene batch-")),root=path.join(tmp,"万妖 工程");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    const cli=(args:string[])=>runCanvasCli(args) as Promise<any>;
    const put=(name:string,value:unknown)=>{const f=path.join(root,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");};
    const read=(name:string)=>fs.readFileSync(path.join(root,name),"utf8");
    const oldFetch=globalThis.fetch;let requests=0;
    globalThis.fetch=async()=>{requests++;throw Error("Backend must not be contacted");};t.after(()=>{globalThis.fetch=oldFetch;});
    await cli(["project","init",root,"--title","独立工程","--id","show"]);
    assert.equal((await cli(["capabilities",root])).projectMode,"folder");
    const base="episodes/ep",file=base+"/scenes/narrative.json";
    put("project.json",{formatVersion:1,id:"show",title:"Show",episodes:["ep"]});
    for(const id of ["old-room","new-room","other-room"]){
        put("assets/scenes/"+id+"/asset.json",{id,kind:"scene",name:id,defaultLook:"main",looks:{main:{main:"image.png"},empty:{}}});
        put("assets/scenes/"+id+"/image.png",id);
    }
    put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"Hero",defaultLook:"day",looks:{day:{portrait:"day.png"}}});
    put("assets/characters/hero/day.png","hero image");
    put("assets/props/scroll/asset.json",{id:"scroll",kind:"prop",name:"Scroll",defaultLook:"one",looks:{one:{main:"scroll.png"}}});
    put("assets/props/scroll/scroll.png","scroll img");
    put(base+"/episode.json",{id:"ep",title:"Episode",scenes:["narrative","other"]});put(base+"/script.md","Original");
    const shots=Array.from({length:24},(_,i)=>({id:"shot-"+i,duration:4,scene:{assetId:"old-room",lookId:"main",notes:"retain"},characters:[{assetId:"hero",presentation:"visible"}],props:[{assetId:"scroll"}],dialogue:"原始台词"}));
    put(file,{id:"narrative",custom:"keep",shots,clips:shots.map((s,i)=>({id:"clip-"+i,shotIds:[s.id]}))});
    put(base+"/scenes/other.json",{id:"other",shots:[{id:"other-shot",duration:4,scene:{assetId:"other-room"},characters:[]}],clips:[{id:"other-clip",shotIds:["other-shot"]}]});
    for(let i=0;i<24;i++)put(base+"/prompts/clip-"+i+".md",i===3?"{{scene:old-room}} {{character:hero}}":"<Picture 1> <Picture 2> <Picture 3>");
    put(base+"/prompts/other-clip.md","<Picture 1>");put("media/videos/old.mp4","Original video");put(base+"/selections.json",{"clip-0":{file:"media/videos/old.mp4"}});
    const target=Array.from({length:23},(_,i)=>"clip-"+i).join(",");
    const preview=(extra:string[]=[])=>cli(["refs","scene-preview",root,"--episode","ep","--scene","narrative","--asset","new-room","--clips",target,...extra]);
    const blocked=await preview(["--look","empty"]);assert.equal(blocked.plan,null);
    const plan=await preview();assert.equal(plan.affected.length,23);assert.equal(plan.plan.changes.length,1);assert.equal(plan.changedShotIds.length,23);
    assert.ok(plan.affected.find((c:any)=>c.clipId==="clip-3").promptReviewReasons.some((v:string)=>v.includes("Prompt reference blocked")));
    await assert.rejects(()=>cli(["refs","scene-preview",root,"--episode","ep","--scene","narrative","--asset","new-room","--clips","clip-0,other-clip"]),/within the selected narrative scene/);
    const planPath=path.join(tmp,"plan.json"),apply=()=>cli(["refs","scene-apply",root,"--plan",planPath,"--edit-only"]);
    const forged=structuredClone(plan),changed=JSON.parse(forged.plan.changes[0].after);changed.shots[0].dialogue="forged";
    forged.plan=buildFolderEditPlan(forged.plan.inputs,[{path:file,after:JSON.stringify(changed)}]);fs.writeFileSync(planPath,JSON.stringify(forged));
    await assert.rejects(apply,/Folder inputs changed/);
    fs.writeFileSync(planPath,JSON.stringify(plan));assert.equal((await apply()).writes,1);assert.equal((await apply()).writes,0);
    const updated=JSON.parse(read(file));assert.equal(updated.custom,"keep");
    assert.equal(updated.shots.filter((s:any)=>s.scene.assetId==="new-room").length,23);assert.deepEqual(updated.shots[23],shots[23]);
    for(let i=0;i<23;i++){const s=updated.shots[i];assert.deepEqual(s.characters,shots[i].characters);assert.deepEqual(s.props,shots[i].props);assert.equal(s.dialogue,shots[i].dialogue);assert.equal(s.scene.notes,"retain");}
    assert.equal(read(base+"/prompts/clip-3.md"),"{{scene:old-room}} {{character:hero}}");
    assert.equal(read("media/videos/old.mp4"),"Original video");assert.equal(JSON.parse(read(base+"/selections.json"))["clip-0"].file,"media/videos/old.mp4");
    const audit=await cli(["refs","audit",root,"--episode","ep"]);assert.equal(audit.summary.formalClips,25);assert.equal(audit.issues.length,1);assert.equal(audit.issues[0].clipId,"clip-3");assert.equal(audit.details,undefined);
    const detail=await cli(["refs","audit",root,"--episode","ep","--clips","clip-0,other-clip","--details"]);assert.equal(detail.details.length,2);assert.equal(detail.ok,true);
    put(base+"/prompts/clip-0.md","<Picture 99>");assert.equal((await cli(["refs","audit",root,"--episode","ep","--clips","clip-0"])).issues[0].code,"PROMPT_REFERENCE_INVALID");
    await assert.rejects(apply,/Folder inputs changed/);
    assert.equal(requests,0);
});

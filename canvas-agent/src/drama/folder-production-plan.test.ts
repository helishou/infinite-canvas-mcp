import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash,randomUUID} from "node:crypto";
import {initFolderProject,readFolderProject} from "./folder-project.js";
import {appendFolderHistory,folderClipInput,folderExecutionHash} from "./folder-execution.js";
import {previewFolderProductionPlan,verifyFolderProductionPlan,verifyFolderProductionPlanCurrent} from "./folder-production-plan.js";

const hash=(v:string)=>createHash("sha256").update(v).digest("hex"),json=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
function fixture(t:TestContext,episodes=["e"],clips=5){
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"folder-plan-")),root=path.join(parent,"工程");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));initFolderProject(root,{id:"project",title:"Plan"});
    const write=(file:string,value:string)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,value);};
    const read=(file:string)=>fs.readFileSync(path.join(root,file),"utf8");
    write("project.json",json({formatVersion:1,id:"project",title:"Plan",episodes}));
    for(const episodeId of episodes){
        const base="episodes/"+episodeId;
        write(base+"/episode.json",json({id:episodeId,title:episodeId,scenes:["sc"]}));
        write(base+"/script.md","story");
        const shots=Array.from({length:clips},(_,i)=>({id:"s"+i,characters:[],duration:2}));
        write(base+"/scenes/sc.json",json({id:"sc",shots,clips:shots.map((s,i)=>({id:"c"+i,shotIds:[s.id]}))}));
        for(let i=0;i<clips;i++)write(base+"/prompts/c"+i+".md","prompt "+i);
        write(base+"/selections.json",json({}));
    }
    const setBoundaries=(episodeId:string,boundaries:unknown[])=>{const file="episodes/"+episodeId+"/episode.json";write(file,json({...JSON.parse(read(file)),boundaries}));};
    const tail=(from:string,to:string)=>({from,to,tailFrame:true,motionContext:false,reason:"tail"});
    const selectExecution=(episodeId:string,clipId:string,model="model",size?:string)=>{
        const project=readFolderProject(root),input={clip:folderClipInput(project,episodeId,clipId),model,...(size?{size}:{}),workflowRevision:"v1:"+hash("workflow"),engineModel:"engine",channelId:"channel",routeHash:hash("route")};
        const a={version:1 as const,kind:"attempt" as const,id:randomUUID(),projectId:project.project.id,scope:hash("scope"),taskId:"folder-video-"+hash(randomUUID()),createdAt:new Date().toISOString(),inputHash:folderExecutionHash(input),input};
        const file="media/videos/"+randomUUID()+".mp4",bytes="fake fixture bytes "+file;
        write(file,bytes);
        appendFolderHistory(project,a);
        const take={version:1 as const,kind:"take" as const,id:randomUUID(),projectId:project.project.id,episodeId,clipId,createdAt:new Date().toISOString(),file,sha256:hash(bytes),source:"execution" as const,taskId:a.taskId,attemptId:a.id,inputHash:a.inputHash,engineTaskId:"engine-task",requestId:"request",actualReferences:[]};
        appendFolderHistory(project,take);
        const selections="episodes/"+episodeId+"/selections.json";write(selections,json({...JSON.parse(read(selections)),[clipId]:{file,sha256:take.sha256,takeId:take.id}}));
        return take;
    };
    return {root,write,read,setBoundaries,tail,selectExecution};
}
test("300 formal targets across three episodes freeze stable order, exact scope and deterministic digest",t=>{
    const f=fixture(t,["e1","e2","e3"],100);
    const plan=previewFolderProductionPlan(f.root,{episodeIds:["e3","e1","e2"],model:"model"});
    assert.equal(plan.targets.length,300);
    assert.deepEqual(plan.targets.slice(0,2).map(t=>[t.episodeId,t.clipId]),[["e1","c0"],["e1","c1"]]);
    assert.equal(plan.targets.at(-1)?.episodeId,"e3");assert.equal(plan.targets.at(-1)?.clipId,"c99");
    assert.ok(plan.targets.every(t=>t.disposition==="generate"));
    assert.equal(previewFolderProductionPlan(f.root,{targets:[...plan.request.targets].reverse(),model:"model"}).id,plan.id);
    assert.equal(verifyFolderProductionPlanCurrent(readFolderProject(f.root),JSON.parse(JSON.stringify(plan))).id,plan.id);
    assert.equal(plan.mediaSubmitted,false);
});
test("planned tail uses approved generated predecessor; selected outside scope requires exact current receipt",t=>{
    const f=fixture(t);f.setBoundaries("e",[f.tail("c0","c1"),f.tail("c1","c2")]);
    const take=f.selectExecution("e","c0");
    const plan=previewFolderProductionPlan(f.root,{targets:[{episodeId:"e",clipId:"c2"},{episodeId:"e",clipId:"c1"}],model:"model"});
    assert.equal(plan.targets[0].predecessor?.mode,"selected");
    assert.equal(plan.targets[0].predecessor?.mode==="selected"&&plan.targets[0].predecessor.takeId,take.id);
    assert.deepEqual(plan.targets[1].predecessor,{mode:"planned",episodeId:"e",clipId:"c1",creativeInputHash:plan.targets[0].creativeInputHash});
    const newParent=previewFolderProductionPlan(f.root,{targets:[{episodeId:"e",clipId:"c1"},{episodeId:"e",clipId:"c0"}],model:"model"});
    assert.equal(newParent.targets[1].predecessor?.mode,"planned");
    f.write("episodes/e/prompts/c0.md","new source");
    const stale=previewFolderProductionPlan(f.root,plan.request);
    assert.equal(stale.targets[0].disposition,"blocked");assert.equal(stale.targets[1].disposition,"blocked");
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan),/basis changed/);
});
test("skip candidate requires exact selected current receipt and model/size; no legacy shortcut",t=>{
    const f=fixture(t),take=f.selectExecution("e","c0","model","864x480");
    const req={targets:[{episodeId:"e",clipId:"c0"}],model:"model",size:"864x480",skipCurrentSelected:true};
    const plan=previewFolderProductionPlan(f.root,req);
    assert.equal(plan.targets[0].disposition,"skip");assert.equal(plan.targets[0].selectedEvidence?.takeId,take.id);
    assert.equal(previewFolderProductionPlan(f.root,{...req,model:"different"}).targets[0].disposition,"generate");
    assert.equal(previewFolderProductionPlan(f.root,{...req,size:undefined}).targets[0].disposition,"generate");
    f.selectExecution("e","c0","model","864x480");
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan),/basis changed/);
    const selection="episodes/e/selections.json";
    const selected=JSON.parse(f.read(selection));delete selected.c0.takeId;f.write(selection,json(selected));
    assert.equal(previewFolderProductionPlan(f.root,req).targets[0].disposition,"generate");
});
test("unsupported motion and dependent blocked chain do not stop independent targets; malformed plan and scope rejected",t=>{
    const f=fixture(t);
    f.setBoundaries("e",[{from:"c0",to:"c1",tailFrame:false,motionContext:true,reason:"motion"},f.tail("c1","c2")]);
    const plan=previewFolderProductionPlan(f.root,{episodeIds:["e"],model:"model"});
    assert.deepEqual(plan.targets.map(t=>t.disposition),["generate","blocked","blocked","generate","generate"]);
    assert.match(plan.targets[1].reason!,/Unsupported motion/);
    assert.match(plan.targets[2].reason!,/blocked/);
    assert.throws(()=>verifyFolderProductionPlan({...plan,id:"0".repeat(64)}),/digest mismatch/);
    assert.throws(()=>previewFolderProductionPlan(f.root,{targets:[{episodeId:"e",clipId:"c0"},{episodeId:"e",clipId:"c0"}],model:"model"}),/duplicate/);
    assert.throws(()=>previewFolderProductionPlan(f.root,{targets:[{episodeId:"e",clipId:"unknown"}],model:"model"}),/Unknown/);
});

test("saved clip models resolve per target, inherit episode and project, freeze and detect changes",t=>{
    const f=fixture(t,["e"],3);
    const scene="episodes/e/scenes/sc.json",ep="episodes/e/episode.json";
    const doc=JSON.parse(f.read(scene));
    doc.clips[0].videoModel="clip";
    f.write(scene,json(doc));
    f.write(ep,json({...JSON.parse(f.read(ep)),defaults:{videoModel:"episode"}}));
    f.write("project.json",json({...JSON.parse(f.read("project.json")),videoModel:"project"}));
    const req={episodeIds:["e"],defaultModel:"global"};
    const plan=previewFolderProductionPlan(f.root,req);
    assert.deepEqual(plan.targets.map(r=>[r.model,r.useSavedModel]),[["clip",true],["episode",true],["episode",true]]);
    verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan);
    f.write(ep,json({...JSON.parse(f.read(ep)),defaults:{}}));
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan),/basis changed/);
    assert.deepEqual(previewFolderProductionPlan(f.root,req).targets.map(r=>r.model),["clip","project","project"]);
    const override=previewFolderProductionPlan(f.root,{...req,model:"request"});
    assert.deepEqual(override.targets.map(r=>r.model),["request","request","request"]);
    assert.equal(override.targets.some(r=>r.useSavedModel),false);
});

test("saved per-Clip size drives mixed episode plans and is part of frozen creative identity",t=>{
    const f=fixture(t,["e"],3);
    const scene="episodes/e/scenes/sc.json",doc=JSON.parse(f.read(scene));
    doc.clips[0].videoSize="864x480";doc.clips[1].videoSize="1280x704";f.write(scene,json(doc));
    const request={episodeIds:["e"],model:"model"};
    const plan=previewFolderProductionPlan(f.root,request);
    assert.deepEqual(plan.targets.map(r=>r.size),["864x480","1280x704",undefined]);
    verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan);
    doc.clips[1].videoSize="640x352";f.write(scene,json(doc));
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan),/basis changed/);
    assert.deepEqual(previewFolderProductionPlan(f.root,{...request,size:"960x544"}).targets.map(r=>r.size),["960x544","960x544","960x544"]);
});


test("project and episode video size defaults apply only where no Clip override exists",t=>{
    const f=fixture(t,["e","e2"],3),scene="episodes/e/scenes/sc.json",episode="episodes/e/episode.json";
    const manifest=JSON.parse(f.read("project.json")),ep=JSON.parse(f.read(episode)),doc=JSON.parse(f.read(scene));
    doc.clips[0].videoSize="864x480";
    f.write(scene,json(doc));f.write(episode,json({...ep,defaults:{videoSize:"1280x704"}}));
    f.write("project.json",json({...manifest,videoSize:"480x864"}));
    const req={episodeIds:["e","e2"],model:"model"};
    const plan=previewFolderProductionPlan(f.root,req);
    assert.deepEqual(plan.targets.map(r=>r.size),["864x480","1280x704","1280x704","480x864","480x864","480x864"]);
    const current=readFolderProject(f.root);
    assert.equal(folderClipInput(current,"e2","c0").savedVideoSize,"480x864");
    assert.equal(folderClipInput(current,"e","c0").savedVideoSize,"864x480");
    f.write("project.json",json({...manifest,videoSize:"704x1280"}));
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),plan),/basis changed/);
    const changed=previewFolderProductionPlan(f.root,req);
    assert.deepEqual(changed.targets.map(r=>r.size),["864x480","1280x704","1280x704","704x1280","704x1280","704x1280"]);
    assert.equal(changed.targets[0].creativeInputHash,plan.targets[0].creativeInputHash);
    assert.notEqual(changed.targets[3].creativeInputHash,plan.targets[3].creativeInputHash);
});
test("an archived episode blocks its own explicit targets and invalidates previously reviewed runnable plans only where targeted",t=>{
    const f=fixture(t,["e1","e2"],2);
    const selected=previewFolderProductionPlan(f.root,{episodeIds:["e1","e2"],model:"model"});
    const independent=previewFolderProductionPlan(f.root,{episodeIds:["e2"],model:"model"});
    const file="episodes/e1/episode.json";
    f.write(file,json({...JSON.parse(f.read(file)),archivedAt:"2027-01-02T00:00:00Z"}));
    const current=previewFolderProductionPlan(f.root,selected.request);
    assert.deepEqual(current.targets.map(r=>r.disposition),["blocked","blocked","generate","generate"]);
    assert.ok(current.targets.slice(0,2).every(r=>/归档/.test(r.reason!)));
    assert.throws(()=>verifyFolderProductionPlanCurrent(readFolderProject(f.root),selected),/basis changed/);
    assert.equal(verifyFolderProductionPlanCurrent(readFolderProject(f.root),independent).id,independent.id);
});

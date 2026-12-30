import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import express from "express";
import {initFolderProject,readFolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {readFolderHistory} from "@basketikun/canvas-agent/drama/folder-execution";

const PNG=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==","base64");
const MP4=Buffer.from("00000018667479706d703432000000006d70343269736f6d","hex");
const revision="v1:"+"a".repeat(64);

test("folder public HTTP uses actual dispatcher, persistent exact receipts, archive and explicit adoption without extra submissions",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-execution-")),root=path.join(tmp,"万妖 工程 [执行]");
    const previous=process.env.INFINITE_CANVAS_DATA_DIR;process.env.INFINITE_CANVAS_DATA_DIR=tmp;
    const previousMedia=process.env.INFINITE_CANVAS_MEDIA_DIR;process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(tmp,"archive");
    const [{BackendDatabase},{createStores},{CanvasVideoDispatcher},{CanvasGenerationService},{BackendEventBus},{FolderExecutionService},{registerFolderProjectRoutes}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("../canvas/video-dispatcher.js"),import("../canvas/generation-service.js"),import("../events.js"),import("./folder-execution-service.js"),import("./folder-project-routes.js")]);
    initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(relative:string,value:unknown)=>{const f=path.join(root,relative);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,Buffer.isBuffer(value)?value:typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");};
    const base="episodes/ep",prompt=base+"/prompts/c.md",target={episodeId:"ep",clipId:"c"};
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["ep"]});
    put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"Hero",defaultLook:"day",looks:{day:{portrait:"day.png"}}});put("assets/characters/hero/day.png",PNG);
    put(base+"/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});put(base+"/script.md","story");
    put(base+"/scenes/sc.json",{id:"sc",shots:[{id:"s1",duration:4,characters:[{assetId:"hero",presentation:"visible"}],visual:"A"},{id:"s2",duration:5,characters:[]}],clips:[{id:"c",shotIds:["s1"]},{id:"other",shotIds:["s2"]}]});
    put(prompt,"{{character:hero.identity}} walks.");put(base+"/prompts/other.md","Another shot");
    put("media/videos/original.mp4","old-video");put(base+"/selections.json",{c:{file:"media/videos/original.mp4"}});
    const requests:any[]=[];let workflowRevision=revision,allowExecution=true,hold=false,loseResponse=false;
    const engine=express();engine.use(express.json({limit:"2mb"}));
    engine.get("/v1/models/:name",(_req,res)=>res.json({id:"fixed",capability:"video",workflow_revision:workflowRevision,execution_only:{allowed:allowExecution,textCalls:0},fields:[{id:"prompt",node:"1",input:"text",type:"text",isPrompt:true},{id:"image1",node:"2",input:"image",type:"image"},{id:"seconds",node:"3",input:"seconds",type:"number"}],image_input:{counts:[1],field_ids:["image1"]},media_inputs:{images:["image1"],videos:[],audios:[]}}));
    engine.post("/v1/videos/pinned",(req,res)=>{requests.push(req.body);if(loseResponse){res.status(503).json({error:"simulated lost acknowledgment"});return;}res.status(202).json({id:"upstream-"+requests.length,workflow_revision:workflowRevision});});
    engine.get("/v1/videos/:id",(req,res)=>{res.json({id:req.params.id,status:hold?"running":"succeeded",progress:hold?0.5:1,media:hold?[]:[{url:engineUrl+"/media/output.mp4",mime_type:"video/mp4",filename:"output.mp4"}]});});
    engine.get("/media/output.mp4",(_req,res)=>res.type("video/mp4").send(MP4));
    const engineServer=engine.listen(0,"127.0.0.1");await once(engineServer,"listening");const engineUrl="http://127.0.0.1:"+(engineServer.address() as any).port;
    let db=new BackendDatabase(path.join(tmp,"runtime.sqlite")),stores=createStores(db);
    const model="fixture::fixed";
    stores.settings.set("ai.config",{channels:[{id:"fixture",kind:"api",apiFormat:"openai",baseUrl:engineUrl,models:[{name:"fixed",capability:"video"}]}]});
    let backend:ReturnType<typeof engine.listen>|undefined,dispatcher:InstanceType<typeof CanvasVideoDispatcher>,url:string,session:string;
    const setup=async()=>{
        dispatcher=new CanvasVideoDispatcher(stores,{} as never,{} as never);
        const gen=new CanvasGenerationService({} as never,stores,new BackendEventBus(),undefined,dispatcher);
        const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"},new FolderExecutionService(stores,gen,task=>dispatcher.reclaim(task.id)));
        backend=app.listen(0,"127.0.0.1");await once(backend,"listening");url="http://127.0.0.1:"+(backend.address() as any).port+"/folder-projects";
        const opened=await call("/open",{directory:root});assert.equal(opened.status,200,JSON.stringify(opened.data));session=opened.data.sessionId;
    };
    const shutdown=async()=>{if(backend){backend.closeAllConnections();const b=backend;await new Promise<void>(r=>b.close(()=>r()));backend=undefined;}};
    t.after(async()=>{await shutdown();engineServer.closeAllConnections();await new Promise<void>(r=>engineServer.close(()=>r()));db.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_DATA_DIR;else process.env.INFINITE_CANVAS_DATA_DIR=previous;if(previousMedia===undefined)delete process.env.INFINITE_CANVAS_MEDIA_DIR;else process.env.INFINITE_CANVAS_MEDIA_DIR=previousMedia;fs.rmSync(tmp,{recursive:true,force:true});});
    const call=async(route:string,body?:unknown)=>{
        const r=await fetch(url+route,{method:body===undefined?"GET":"POST",headers:{authorization:"Bearer test","content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
        return {status:r.status,data:await r.json()};
    };
    const action=(name:string,body?:unknown)=>call("/"+session+"/"+name,body);
    const history=()=>action("history?episodeId=ep&clipId=c");
    const plan=()=>action("preview",{...target,model,size:"864x480"});
    await setup();
    assert.equal((await action("models")).data.models[0].id,model);
    const p=await plan();assert.equal(p.status,200,JSON.stringify(p.data));assert.equal(p.data.input.clip.compiledPrompt,"<Picture 1> walks.");assert.equal(requests.length,0);
    const initial={...target,model,size:"864x480",attemptId:randomUUID(),expectedHash:p.data.inputHash};
    put(prompt,"{{character:hero.identity}} waits.");
    assert.equal((await action("run",initial)).status,409);assert.equal(requests.length,0);
    put(prompt,"{{character:hero.identity}} walks.");workflowRevision="v1:"+"b".repeat(64);assert.equal((await action("run",initial)).status,409);workflowRevision=revision;
    allowExecution=false;assert.equal((await plan()).status,400);allowExecution=true;
    hold=true;const run=await action("run",initial);assert.equal(run.status,201,JSON.stringify(run.data));const taskId=run.data.attempt.taskId;
    const replay=await action("run",initial);assert.equal(replay.data.attempt.taskId,taskId);
    assert.equal((await action("run",{...initial,attemptId:randomUUID()})).status,400);
    assert.equal((await action("capture",{...target,attemptId:initial.attemptId})).status,400);
    hold=false;
    for(let i=0;i<200&&stores.tasks.get(taskId)?.status!=="succeeded";i++){if(stores.tasks.get(taskId)?.status==="failed")throw Error(stores.tasks.get(taskId)?.error||"failed");await new Promise(r=>setTimeout(r,30));}
    assert.equal(stores.tasks.get(taskId)?.status,"succeeded",JSON.stringify(stores.tasks.get(taskId)));assert.equal(requests.length,1);assert.equal(requests[0].prompt,"<Picture 1> walks.");
    assert.equal(requests[0].expected_workflow_revision,revision);assert.equal(requests[0].executionOnly??requests[0].execution_only,true);
    assert.ok(JSON.stringify(requests[0]).includes(PNG.toString("base64")));
    assert.equal(stores.projects.list().length,0);
    assert.equal(readFolderProject(root).episodes.ep.selections.c.file,"media/videos/original.mp4");
    assert.equal(readFolderHistory(readFolderProject(root),"ep","c").takes.length,1);
    // Persist across backend process/store recreation, not just the in-memory session.
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    const afterRestart=await action("run",initial);assert.equal(afterRestart.status,201,JSON.stringify(afterRestart.data));assert.equal(afterRestart.data.attempt.taskId,taskId);assert.equal(requests.length,1);
    put(prompt,"{{character:hero.identity}} changed after the task.");
    const capture=await action("capture",{...target,attemptId:initial.attemptId});assert.equal(capture.status,200,JSON.stringify(capture.data));const take=capture.data.take;
    assert.deepEqual(fs.readFileSync(path.join(root,take.file)),MP4);
    assert.equal((await action("capture",{...target,attemptId:initial.attemptId})).data.take.id,take.id);
    const h=await history();assert.equal(h.status,200,JSON.stringify(h.data));assert.equal(h.data.takes.length,2);assert.equal(h.data.takes.find((x:any)=>x.id===take.id).verified,true);assert.equal(h.data.takes.find((x:any)=>x.id===take.id).inputOutdated,true);
    const selected=await action("adopt",{...target,takeId:take.id,selectionHash:h.data.selectionHash});assert.equal(selected.status,200,JSON.stringify(selected.data));
    assert.equal(readFolderProject(root).episodes.ep.selections.c.takeId,take.id);
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"{{character:hero.identity}} changed after the task.");
    assert.equal(fs.readFileSync(path.join(root,"media/videos/original.mp4"),"utf8"),"old-video");
    const old=h.data.takes.find((x:any)=>x.source==="local");
    assert.equal((await action("adopt",{...target,takeId:old.id,selectionHash:h.data.selectionHash})).status,409);
    const latest=await history();assert.equal((await action("adopt",{...target,takeId:old.id,selectionHash:latest.data.selectionHash})).status,200);
    assert.equal(readFolderProject(root).episodes.ep.selections.c.takeId,old.id);
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"{{character:hero.identity}} changed after the task.");
    const media=await fetch(url+"/"+session+"/media?"+new URLSearchParams({...target,file:take.file,sha256:take.sha256,token:"test"}));assert.equal(media.status,200);assert.deepEqual(Buffer.from(await media.arrayBuffer()),MP4);
    assert.equal(requests.length,1);assert.equal(stores.tasks.list({kind:"canvas-video"}).length,1);
    const {execFile}=await import("node:child_process"),{promisify}=await import("node:util");
    const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js"),...args],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url.replace(/\/folder-projects$/,""),INFINITE_CANVAS_BACKEND_TOKEN:"test"}})).stdout);
    const cliHistory=await cli(["folder","history",root,"--episode","ep","--clip","c"]);assert.equal(cliHistory.attempts[0].taskId,taskId);
    const cliReplay=await cli(["folder","run",root,"--episode","ep","--clip","c","--model",model,"--size","864x480","--attempt-id",initial.attemptId,"--basis",initial.expectedHash,"--execution-only"]);assert.equal(cliReplay.attempt.taskId,taskId);assert.equal(requests.length,1);

    assert.throws(()=>dispatcher.retry(stores.tasks.get(taskId)!),/original folder/);
    // A copied folder with the same episode and clip IDs cannot claim the original task.
    const copy=path.join(tmp,"copy");fs.cpSync(root,copy,{recursive:true});const copied=await call("/open",{directory:copy});
    const copiedHistory=await call("/"+copied.data.sessionId+"/history?episodeId=ep&clipId=c");assert.equal(copiedHistory.data.takes.find((x:any)=>x.id===take.id).verified,false);
    assert.equal((await call("/"+copied.data.sessionId+"/run",initial)).status,400);assert.equal(requests.length,1);
    // A submission whose upstream response is lost must stay attached to the exact attempt.
    const nextPlan=await plan();const second={...initial,attemptId:randomUUID(),expectedHash:nextPlan.data.inputHash};
    loseResponse=true;const secondRun=await action("run",second);assert.equal(secondRun.status,201,JSON.stringify(secondRun.data));const pendingId=secondRun.data.attempt.taskId;
    for(let i=0;i<200&&stores.tasks.get(pendingId)?.status!=="failed";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(pendingId)?.status,"failed");assert.equal(requests.length,2);
    const pending=await history();assert.equal(pending.data.attempts.find((x:any)=>x.taskId===pendingId).pending,true);
    assert.equal((await action("run",{...second,attemptId:randomUUID()})).status,400);
    assert.equal((await action("run",second)).data.attempt.taskId,pendingId);
    await action("reclaim",{...target,attemptId:second.attemptId});
    assert.equal(requests.length,2,"reconciliation and replay must not submit again");

});

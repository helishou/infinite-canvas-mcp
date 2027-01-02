import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import express from "express";
import {initFolderProject,readFolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {readFolderHistory,appendFolderHistory,folderExecutionHash} from "@basketikun/canvas-agent/drama/folder-execution";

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
    put(base+"/scenes/sc.json",{id:"sc",shots:[{id:"s1",duration:4,characters:[{assetId:"hero",presentation:"visible"}],visual:"A"},{id:"s2",duration:5,characters:[]}],clips:[{id:"c",shotIds:["s1"],videoSize:"864x480"},{id:"other",shotIds:["s2"]}]});
    put(prompt,"{{character:hero.identity}} walks.");put(base+"/prompts/other.md","Another shot");
    put("media/videos/original.mp4","old-video");put(base+"/selections.json",{c:{file:"media/videos/original.mp4"}});
    const requests:any[]=[];let workflowRevision=revision,allowExecution=true,hold=false,loseResponse=false;
    let nextModelInfo:(()=>void)|undefined;
    let nativeTela=false,outputVideo=MP4,modelCounts=[0,1];
    const engine=express();engine.use(express.json({limit:"2mb"}));
    engine.get("/v1/models/:name",(_req,res)=>{const hook=nextModelInfo;nextModelInfo=undefined;hook?.();return res.json({id:_req.params.name,capability:"video",...(nativeTela?{driver:"tela"}:{}),workflow_revision:workflowRevision,execution_only:{allowed:allowExecution,textCalls:0},fields:[{id:"prompt",node:"1",input:"text",type:"text",isPrompt:true},{id:"image1",node:"2",input:"image",type:"image"},{id:"seconds",node:"3",input:"seconds",type:"number"}],image_input:{counts:modelCounts,field_ids:["image1"]},media_inputs:{images:["image1"],videos:[],audios:[]}});});
    const batchManifests=new Map<string,any>(),batchReports=new Map<string,any>(),batchHeaders:any[]=[];
    let journalAvailable=true;
    engine.post("/api/canvas-video-batches",(req,res)=>{
        if(!journalAvailable)return res.status(503).json({error:"journal offline"});
        const prior=batchManifests.get(req.body.id);
        if(prior&&JSON.stringify(prior)!==JSON.stringify(req.body))return res.status(409).json({error:"immutable"});
        batchManifests.set(req.body.id,req.body);return res.json(req.body);
    });
    engine.post("/api/canvas-video-batches/:id/report",(req,res)=>{
        if(!journalAvailable)return res.status(503).json({error:"journal offline"});
        if(!batchManifests.get(req.params.id)?.segments.some((r:any)=>r.key===req.body.key))return res.sendStatus(409);
        batchReports.set(req.params.id+"/"+req.body.key,req.body);return res.json({ok:true});
    });
    engine.post("/v1/videos/pinned",(req,res)=>{requests.push(req.body);
        const id=req.headers["x-canvas-batch-id"],key=req.headers["x-canvas-batch-segment"];
        if(id){assert.ok(batchManifests.get(String(id))?.segments.some((s:any)=>s.key===key));batchHeaders.push({id,key,prompt:req.body.prompt});}
        if(loseResponse){res.status(503).json({error:"simulated lost acknowledgment"});return;}res.status(202).json({id:"upstream-"+requests.length,workflow_revision:workflowRevision});});
    engine.get("/v1/videos/:id",(req,res)=>{res.json({id:req.params.id,status:hold?"running":"succeeded",progress:hold?0.5:1,media:hold?[]:[{url:engineUrl+"/media/output.mp4",mime_type:"video/mp4",filename:"output.mp4"}]});});
    engine.get("/media/output.mp4",(_req,res)=>res.type("video/mp4").send(outputVideo));
    const engineServer=engine.listen(0,"127.0.0.1");await once(engineServer,"listening");const engineUrl="http://127.0.0.1:"+(engineServer.address() as any).port;
    let db=new BackendDatabase(path.join(tmp,"runtime.sqlite")),stores=createStores(db);
    const model="fixture::fixed";
    stores.settings.set("ai.config",{videoModel:model,channels:[{id:"fixture",kind:"api",apiFormat:"openai",baseUrl:engineUrl,models:[{name:"fixed",capability:"video"},{name:"alternate",capability:"video"}]}]});
    let failBeforeAdmission=false;
    let captureWorker:InstanceType<typeof FolderExecutionService>;
    let stopCaptureWorker:(()=>void)|undefined;
    let backend:ReturnType<typeof engine.listen>|undefined,dispatcher:InstanceType<typeof CanvasVideoDispatcher>,url:string,session:string;
    const setup=async()=>{
        dispatcher=new CanvasVideoDispatcher(stores,{} as never,{} as never);
        const gen=new CanvasGenerationService({} as never,stores,new BackendEventBus(),undefined,dispatcher);
        const app=express();app.use(express.json());captureWorker=new FolderExecutionService(stores,{start:async(...args:Parameters<typeof gen.start>)=>{if(failBeforeAdmission)throw Error("simulated interruption before task admission");return gen.start(...args);}},task=>dispatcher.reclaim(task.id));registerFolderProjectRoutes(app,{token:"test"},captureWorker);
        backend=app.listen(0,"127.0.0.1");await once(backend,"listening");url="http://127.0.0.1:"+(backend.address() as any).port+"/folder-projects";
        const opened=await call("/open",{directory:root});assert.equal(opened.status,200,JSON.stringify(opened.data));session=opened.data.sessionId;
    };
    const shutdown=async()=>{stopCaptureWorker?.();stopCaptureWorker=undefined;if(backend){backend.closeAllConnections();const b=backend;await new Promise<void>(r=>b.close(()=>r()));backend=undefined;}};
    t.after(async()=>{await shutdown();engineServer.closeAllConnections();await new Promise<void>(r=>engineServer.close(()=>r()));db.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_DATA_DIR;else process.env.INFINITE_CANVAS_DATA_DIR=previous;if(previousMedia===undefined)delete process.env.INFINITE_CANVAS_MEDIA_DIR;else process.env.INFINITE_CANVAS_MEDIA_DIR=previousMedia;fs.rmSync(tmp,{recursive:true,force:true});});
    const call=async(route:string,body?:unknown)=>{
        const r=await fetch(url+route,{method:body===undefined?"GET":"POST",headers:{authorization:"Bearer test","content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
        return {status:r.status,data:await r.json()};
    };
    const action=(name:string,body?:unknown)=>call("/"+session+"/"+name,body);
    const history=()=>action("history?episodeId=ep&clipId=c");
    const queue=async()=>{const result=await action("queue");assert.equal(result.status,200,JSON.stringify(result.data));return result.data.tasks;};
    const plan=()=>action("preview",{...target,model,size:"864x480"});
    await setup();
    assert.equal((await action("models")).data.models[0].id,model);
    const saveModels=(segmentIds:string[],model:string|null,expected:Record<string,string|null>)=>action("segment-video-models",{episodeId:"ep",segmentIds,model,expected});
    const modelsBefore=await action("segment-video-models?episodeId=ep");
    assert.equal(modelsBefore.data.models.c,model);
    assert.deepEqual(modelsBefore.data.explicit,{});
    const alternate="fixture::alternate";
    assert.equal((await saveModels(["c","other"],alternate,{c:null,other:null})).status,200);
    assert.equal((await saveModels(["c"],model,{c:null})).status,409);
    assert.equal((await saveModels(["c"],model,{c:alternate})).status,200);
    const mixed=await action("batch-preview",{episodeId:"ep",clipIds:["c","other"]});
    assert.equal(mixed.status,200,JSON.stringify(mixed.data));
    assert.deepEqual(mixed.data.plan.requests.map((row:any)=>[row.model,row.useSavedModel]),[[model,true],[alternate,true]]);
    const reopened=await call("/open",{directory:root});
    assert.equal(reopened.data.episodes.ep.sceneRecords.sc.clips[1].videoModel,alternate);
    assert.equal((await saveModels(["other"],null,{other:alternate})).status,200);
    // The ordinary folder save endpoint is shared by offline authoring and Studio.
    const manifestRow=reopened.data.files.find((f:any)=>f.file==="project.json");
    const initialManifest=JSON.parse(manifestRow.text);
    const saveDefault=(value:any)=>action("save",{file:"project.json",baseline:manifestRow.text,baselineHash:manifestRow.sha256,text:JSON.stringify(value,null,2)+"\n"});
    assert.equal((await saveDefault({...initialManifest,videoModel:"not-configured"})).status,400);
    const savedDefaults=await saveDefault({...initialManifest,videoModel:alternate,videoSize:"480x864"});
    assert.equal(savedDefaults.status,200,JSON.stringify(savedDefaults.data));
    assert.equal((await action("preview",{episodeId:"ep",clipId:"other"})).data.input.model,alternate);
    assert.equal((await action("preview",{episodeId:"ep",clipId:"other"})).data.input.size,"480x864");
    assert.equal((await action("preview",target)).data.input.size,"864x480");
    assert.equal((await action("preview",target)).data.input.model,model);
    const batchWithDefaults=await action("batch-preview",{episodeId:"ep",clipIds:["c","other"]});
    assert.deepEqual(batchWithDefaults.data.plan.requests.map((row:any)=>[row.model,row.size]),[[model,"864x480"],[alternate,"480x864"]]);
    assert.equal((await saveDefault({...initialManifest,videoModel:model})).status,409);
    const newManifest=savedDefaults.data.files.find((f:any)=>f.file==="project.json");
    assert.equal((await action("save",{file:"project.json",baseline:newManifest.text,baselineHash:newManifest.sha256,text:manifestRow.text})).status,200);
    assert.equal(requests.length,0);

    assert.equal((await action("segment-video-models?episodeId=ep")).data.models.other,model);
    const sizeSet=(values:Record<string,string|null>,expected:Record<string,string|null>)=>action("segment-video-sizes",{episodeId:"ep",values,expected});
    const savedSizes=await sizeSet({c:"1280x704",other:"480x864"},{c:"864x480",other:null});
    assert.equal(savedSizes.status,200,JSON.stringify(savedSizes.data));
    assert.equal(savedSizes.data.mediaSubmitted,false);
    assert.equal((await action("preview",target)).data.input.size,"1280x704");
    assert.equal((await action("batch-preview",{episodeId:"ep",clipIds:["c","other"]})).data.plan.requests[1].size,"480x864");
    const staleSize=await sizeSet({c:"864x480",other:null},{c:"864x480",other:"480x864"});
    assert.equal(staleSize.status,409);
    assert.equal((await action("preview",target)).data.input.size,"1280x704");
    assert.equal((await action("segment-archive",{episodeId:"ep",segmentIds:["c"],archived:true,expected:{c:false}})).status,200);
    assert.equal((await sizeSet({c:"864x480",other:null},{c:"1280x704",other:"480x864"})).status,400);
    assert.equal((await action("segment-archive",{episodeId:"ep",segmentIds:["c"],archived:false,expected:{c:true}})).status,200);
    assert.equal((await sizeSet({c:"864x480",other:null},{c:"1280x704",other:"480x864"})).status,200);
    assert.equal((await sizeSet({c:"864x480",other:null},{c:"1280x704",other:"480x864"})).data.receipt.writes,0);
    assert.equal(requests.length,0);
    const inherited=await action("preview",target);
    assert.equal(inherited.data.input.size,"864x480");
    assert.equal(inherited.data.input.model,model);
    assert.equal((await saveModels(["c"],alternate,{c:model})).status,200);
    assert.equal((await action("run",{...target,model,useSavedModel:true,size:"864x480",attemptId:randomUUID(),expectedHash:inherited.data.inputHash})).status,409);
    assert.equal((await saveModels(["c"],model,{c:alternate})).status,200);
    assert.equal(requests.length,0);
    const p=await plan();assert.equal(p.status,200,JSON.stringify(p.data));assert.equal(p.data.input.clip.compiledPrompt,"<Picture 1> walks.");assert.equal(requests.length,0);
    const initial={...target,model,useSavedModel:true,size:"864x480",attemptId:randomUUID(),expectedHash:p.data.inputHash};
    const archiveCurrent=async()=>{
        const current=await call("/"+session),entry=current.data.files.find((f:any)=>f.file==="episodes/ep/episode.json");
        return {episodeId:"ep",expectedHash:entry.sha256,archived:true};
    };
    const archiveBefore=await archiveCurrent();
    const savedArchive=await action("episodes/archive",archiveBefore);
    assert.equal(savedArchive.status,200,JSON.stringify(savedArchive.data));assert.ok(savedArchive.data.episodes.ep.archivedAt);
    assert.equal((await action("episodes/archive",archiveBefore)).data.receipt.writes,0);
    assert.equal((await plan()).status,400);
    assert.equal((await action("run",initial)).status,400);
    const archiveBatch=await action("batch-preview",{episodeId:"ep",clipIds:["c","other"]});
    assert.equal(archiveBatch.data.plan,null);assert.ok(archiveBatch.data.rows.every((r:any)=>/归档/.test(r.error)));
    const entry=savedArchive.data.files.find((f:any)=>f.file==="episodes/ep/episode.json");
    const restore=await action("episodes/archive",{episodeId:"ep",expectedHash:entry.sha256,archived:false});
    assert.equal(restore.status,200,JSON.stringify(restore.data));assert.equal(restore.data.episodes.ep.archivedAt,undefined);
    assert.equal((await plan()).data.inputHash,p.data.inputHash);assert.equal(requests.length,0);
    assert.equal((await action("episodes/archive",archiveBefore)).status,409);
    put(prompt,"{{character:hero.identity}} waits.");
    assert.equal((await action("run",initial)).status,409);assert.equal(requests.length,0);
    put(prompt,"{{character:hero.identity}} walks.");workflowRevision="v1:"+"b".repeat(64);assert.equal((await action("run",initial)).status,409);workflowRevision=revision;
    allowExecution=false;assert.equal((await plan()).status,400);allowExecution=true;
    hold=true;const run=await action("run",initial);assert.equal(run.status,201,JSON.stringify(run.data));const taskId=run.data.attempt.taskId;
    const replay=await action("run",initial);assert.equal(replay.data.attempt.taskId,taskId);
    const live=(await queue()).find((r:any)=>r.taskId===taskId);assert.ok(["queued","running"].includes(live.state));assert.equal(live.clipId,"c");assert.equal(live.episodeId,"ep");assert.equal(live.attemptId,initial.attemptId);assert.ok(Number.isFinite(Date.parse(live.createdAt)));
    assert.equal((await queue()).length,1);
    const during=await action("episodes/archive",await archiveCurrent());assert.equal(during.status,400);assert.match(during.data.error,/unresolved/);
    assert.equal(readFolderProject(root).episodes.ep.archivedAt,undefined);
    assert.equal((await action("run",{...initial,attemptId:randomUUID()})).status,400);
    assert.equal((await action("capture",{...target,attemptId:initial.attemptId})).status,400);
    hold=false;
    for(let i=0;i<200&&stores.tasks.get(taskId)?.status!=="succeeded";i++){if(stores.tasks.get(taskId)?.status==="failed")throw Error(stores.tasks.get(taskId)?.error||"failed");await new Promise(r=>setTimeout(r,30));}
    assert.equal(stores.tasks.get(taskId)?.status,"succeeded",JSON.stringify(stores.tasks.get(taskId)));assert.equal(requests.length,1);assert.equal((await queue()).find((r:any)=>r.taskId===taskId).state,"capturing");assert.equal(requests[0].prompt,"<Picture 1> walks.");assert.equal(requests[0].model,"fixed");
    assert.equal(requests[0].expected_workflow_revision,revision);assert.equal(requests[0].executionOnly??requests[0].execution_only,true);
    assert.ok(JSON.stringify(requests[0]).includes(PNG.toString("base64")));
    assert.equal(stores.projects.list().length,0);
    assert.equal(readFolderProject(root).episodes.ep.selections.c.file,"media/videos/original.mp4");
    assert.equal(readFolderHistory(readFolderProject(root),"ep","c").takes.length,1);
    // Persist across backend process/store recreation, not just the in-memory session.
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    const afterRestart=await action("run",initial);assert.equal(afterRestart.status,201,JSON.stringify(afterRestart.data));assert.equal((await action("segment-video-models?episodeId=ep")).data.explicit.c,model);assert.equal(afterRestart.data.attempt.taskId,taskId);assert.equal(requests.length,1);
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
    // The per-Clip token survives an independent selection write. The legacy
    // whole-file token remains strict and conflicting same-Clip intent fails.
    const clipBasis=await history();
    put("media/videos/other.mp4","other-video");
    const previousSelections=readFolderProject(root).episodes.ep.selections;
    put(base+"/selections.json",{...previousSelections,other:{file:"media/videos/other.mp4"}});
    assert.equal((await action("adopt",{...target,takeId:take.id,selectionHash:clipBasis.data.selectionHash})).status,409);
    assert.equal((await action("adopt",{...target,takeId:take.id,selectionVersion:clipBasis.data.selectionVersion})).status,200);
    assert.equal(readFolderProject(root).episodes.ep.selections.other.file,"media/videos/other.mp4");
    assert.equal((await action("adopt",{...target,takeId:old.id,selectionVersion:clipBasis.data.selectionVersion})).status,409);
    assert.equal((await action("adopt",{...target,takeId:take.id,selectionVersion:clipBasis.data.selectionVersion})).data.receipt.writes,0);
    put(base+"/selections.json",previousSelections);
    const media=await fetch(url+"/"+session+"/media?"+new URLSearchParams({...target,file:take.file,sha256:take.sha256,token:"test"}));assert.equal(media.status,200);assert.deepEqual(Buffer.from(await media.arrayBuffer()),MP4);
    assert.equal(requests.length,1);assert.equal(stores.tasks.list({kind:"canvas-video"}).length,1);
    const {execFile}=await import("node:child_process"),{promisify}=await import("node:util");
    const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js"),...args],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url.replace(/\/folder-projects$/,""),INFINITE_CANVAS_BACKEND_TOKEN:"test"}})).stdout);
    const cliHistory=await cli(["folder","history",root,"--episode","ep","--clip","c"]);assert.equal(cliHistory.attempts[0].taskId,taskId);
    const cliReplay=await cli(["folder","run",root,"--episode","ep","--clip","c","--model",model,"--size","864x480","--attempt-id",initial.attemptId,"--basis",initial.expectedHash,"--execution-only","--use-saved-model"]);assert.equal(cliReplay.attempt.taskId,taskId);assert.equal(requests.length,1);

    assert.throws(()=>dispatcher.retry(stores.tasks.get(taskId)!),/original folder/);
    // A copied folder with the same episode and clip IDs cannot claim the original task.
    const copy=path.join(tmp,"copy");fs.cpSync(root,copy,{recursive:true});const copied=await call("/open",{directory:copy});
    const isolatedQueue=await call("/"+copied.data.sessionId+"/queue");assert.deepEqual(isolatedQueue.data.tasks,[]);
    const copiedHistory=await call("/"+copied.data.sessionId+"/history?episodeId=ep&clipId=c");assert.equal(copiedHistory.data.takes.find((x:any)=>x.id===take.id).verified,false);
    assert.equal((await call("/"+copied.data.sessionId+"/run",initial)).status,400);assert.equal(requests.length,1);
    // Crash between journal publication and task creation: unchanged input
    // resumes exactly the same request, without discarding the sibling video.
    const other={episodeId:"ep",clipId:"other"},otherPrompt=base+"/prompts/other.md";
    const otherPlan=async()=>action("preview",{...other,model,size:"864x480"});
    const otherHistory=()=>action("history?episodeId=ep&clipId=other");
    const r1={...other,model,size:"864x480",attemptId:randomUUID(),expectedHash:(await otherPlan()).data.inputHash};
    failBeforeAdmission=true;
    assert.equal((await action("run",r1)).status,400);
    const registered=(await otherHistory()).data.attempts[0];
    assert.equal(registered.status,"registered");assert.equal(registered.canCloseUnsubmitted,true);
    assert.equal((await queue()).find((r:any)=>r.taskId===registered.taskId).state,"registered");
    assert.equal(stores.tasks.get(registered.taskId),null);assert.equal(requests.length,1);
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    failBeforeAdmission=false;
    const recovered=await action("run",r1);assert.equal(recovered.status,201,JSON.stringify(recovered.data));assert.equal(recovered.data.attempt.taskId,registered.taskId);
    for(let i=0;i<200&&stores.tasks.get(registered.taskId)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(registered.taskId)?.status,"succeeded");assert.equal(requests.length,2);
    assert.equal((await action("close-unsubmitted",{...other,attemptId:r1.attemptId})).status,400);
    const r2={...r1,attemptId:randomUUID(),expectedHash:(await otherPlan()).data.inputHash};
    failBeforeAdmission=true;assert.equal((await action("run",r2)).status,400);
    failBeforeAdmission=false;
    const reserved=(await otherHistory()).data.attempts.find((a:any)=>a.id===r2.attemptId);
    put(otherPrompt,"Changed offline");
    assert.equal((await action("run",r2)).status,409);
    const newRequest={...r2,attemptId:randomUUID(),expectedHash:(await otherPlan()).data.inputHash};
    assert.equal((await action("run",newRequest)).status,400);
    const closed=await cli(["folder","close-unsubmitted",root,"--episode","ep","--clip","other","--attempt-id",r2.attemptId]);
    assert.equal(closed.status,"closed_unsubmitted");assert.equal(closed.pending,false);
    assert.equal((await action("close-unsubmitted",{...other,attemptId:r2.attemptId})).data.status,"closed_unsubmitted");
    assert.equal((await action("run",r2)).status,400);
    // SQLite itself fences an old delayed caller, including one from a
    // separate Backend connection, before any upstream request can occur.
    const concurrent=new BackendDatabase(path.join(tmp,"runtime.sqlite"));
    try{assert.throws(()=>concurrent.createTask(reserved.taskId,"canvas-video",{},{}),/folder attempt closed/);}finally{concurrent.close();}
    const r3=await action("run",newRequest);assert.equal(r3.status,201,JSON.stringify(r3.data));
    for(let i=0;i<200&&stores.tasks.get(r3.data.attempt.taskId)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(r3.data.attempt.taskId)?.status,"succeeded");assert.equal(requests.length,3);
    assert.equal(readFolderProject(root).episodes.ep.selections.c.takeId,old.id);
    assert.equal((await otherHistory()).data.attempts.find((a:any)=>a.id===r2.attemptId).status,"closed_unsubmitted");

    // A submission whose upstream response is lost must stay attached to the exact attempt.
    const nextPlan=await plan();const second={...initial,attemptId:randomUUID(),expectedHash:nextPlan.data.inputHash};
    loseResponse=true;const secondRun=await action("run",second);assert.equal(secondRun.status,201,JSON.stringify(secondRun.data));const pendingId=secondRun.data.attempt.taskId;
    for(let i=0;i<200&&stores.tasks.get(pendingId)?.status!=="failed";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(pendingId)?.status,"failed");assert.equal(requests.length,4);
    const pending=await history();assert.equal(pending.data.attempts.find((x:any)=>x.taskId===pendingId).pending,true);
    assert.equal((await queue()).find((r:any)=>r.taskId===pendingId).state,"reconciling");
    assert.equal((await action("run",{...second,attemptId:randomUUID()})).status,400);
    assert.equal((await action("run",second)).data.attempt.taskId,pendingId);
    await action("reclaim",{...target,attemptId:second.attemptId});
    assert.equal(requests.length,4,"reconciliation and replay must not submit again");
    // Historical journal without the new reservation is not evidence of
    // non-admission; neither a copied folder nor a pruned admitted job can close.
    const legacyId=randomUUID(),legacyPlan=await otherPlan(),scope=reserved.scope;
    const legacyTask="folder-video-"+folderExecutionHash([scope,legacyId]);
    appendFolderHistory(readFolderProject(root),{version:1,kind:"attempt",projectId:"show",id:legacyId,scope,taskId:legacyTask,createdAt:new Date().toISOString(),input:legacyPlan.data.input,inputHash:legacyPlan.data.inputHash});
    assert.equal((await action("close-unsubmitted",{...other,attemptId:legacyId})).status,400);
    assert.equal((await otherHistory()).data.attempts.find((a:any)=>a.id===legacyId).canCloseUnsubmitted,false);
    db.recordTaskTombstone(registered.taskId,"canvas-video","succeeded",registered.createdAt,new Date().toISOString(),1);
    db.db.prepare("DELETE FROM tasks WHERE id=?").run(registered.taskId);
    assert.equal((await action("close-unsubmitted",{...other,attemptId:r1.attemptId})).status,400);
    assert.equal((await otherHistory()).data.attempts.find((a:any)=>a.id===r1.attemptId).status,"pruned");

    // Explicit multi-Clip review: no submission at preview, exact scope,
    // invalid references or stale inputs do not block independent siblings.
    loseResponse=false;
    const sceneFile=base+"/scenes/sc.json",scene=JSON.parse(fs.readFileSync(path.join(root,sceneFile),"utf8"));
    for(const id of ["batchA","batchB","invalid","untouched"]){
        scene.shots.push({id:"shot_"+id,duration:4,characters:[]});
        scene.clips.push({id,shotIds:["shot_"+id]});
        put(base+"/prompts/"+id+".md",id==="invalid"?"<Picture 8>":id);
    }
    put(sceneFile,scene);
    assert.equal((await saveModels(["batchA"],alternate,{batchA:null})).status,200);
    const batchRequest={episodeId:"ep",clipIds:["batchA","batchB","invalid"],size:"864x480"};
    assert.equal((await action("batch-preview",{...batchRequest,clipIds:["batchA","batchA"]})).status,400);
    const batch=await action("batch-preview",batchRequest);
    assert.equal(batch.status,200,JSON.stringify(batch.data));
    assert.equal(batch.data.mediaSubmitted,false);
    assert.deepEqual(batch.data.plan.requests.map((r:any)=>[r.clipId,r.model,r.useSavedModel]),[["batchA",alternate,true],["batchB",model,true]]);
    assert.match(batch.data.rows[2].error,/absent Picture/);
    assert.equal(requests.length,4);
    const planFile=path.join(tmp,"reviewed-batch.json");fs.writeFileSync(planFile,JSON.stringify(batch.data));
    assert.equal((await action("batch-run",{...batch.data.plan,planId:"0".repeat(64)})).status,400);
    const reopenedCopy=await call("/open",{directory:copy});
    assert.equal(reopenedCopy.status,200);
    assert.equal((await call("/"+reopenedCopy.data.sessionId+"/batch-run",batch.data.plan)).status,400);
    put(base+"/prompts/batchA.md","Edited after review");
    const batchResult=await cli(["folder","batch-run",root,"--plan",planFile,"--execution-only"]);
    assert.equal(batchResult.rows.length,2);
    assert.match(batchResult.rows[0].error,/changed|conflict/i);
    const sibling=batchResult.rows[1].result.attempt.taskId;
    for(let i=0;i<200&&stores.tasks.get(sibling)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(sibling)?.status,"succeeded");
    assert.equal(requests.length,5);
    assert.equal(requests[4].prompt,"batchB");assert.equal(requests[4].model,"fixed");
    assert.deepEqual(readFolderHistory(readFolderProject(root),"ep","untouched").attempts,[]);
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    const repeat=await action("batch-run",batch.data.plan);
    assert.equal(repeat.data.rows[1].result.attempt.taskId,sibling);assert.equal(requests.length,5);
    put(base+"/prompts/batchA.md","batchA");
    const restored=await action("batch-run",batch.data.plan);
    assert.equal(restored.status,201,JSON.stringify(restored.data));const restoredId=restored.data.rows[0].result.attempt.taskId;
    for(let i=0;i<200&&stores.tasks.get(restoredId)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(restoredId)?.status,"succeeded");assert.equal(requests.length,6);assert.equal(requests[5].model,"alternate");
    assert.equal(readFolderProject(root).episodes.ep.selections.c.takeId,old.id);
    assert.equal((await action("batch-run",batch.data.plan)).data.rows[0].result.attempt.taskId,restoredId);
    assert.equal(requests.length,6);
    const manifest=JSON.parse(fs.readFileSync(path.join(root,base+"/episode.json"),"utf8"));
    manifest.boundaries=[{from:"batchA",to:"batchB",tailFrame:true,motionContext:false,reason:"continue action"}];
    put(base+"/episode.json",manifest);
    const continuityPreview=await action("batch-preview",{episodeId:"ep",clipIds:["batchA","batchB"],model});
    assert.deepEqual(continuityPreview.data.plan.requests.map((r:any)=>r.clipId),["batchA"]);
    assert.match(continuityPreview.data.rows[1].error,/FOLDER_CONTINUITY_REVIEW_REQUIRED/);
    // Already admitted receipt stays observable after source changes.
    assert.equal((await action("batch-run",batch.data.plan)).data.rows[1].result.attempt.taskId,sibling);
    assert.equal(requests.length,6);
    manifest.boundaries=[{from:"batchA",to:"batchB",tailFrame:false,motionContext:false,reason:"explicit cut"}];
    put(base+"/episode.json",manifest);
    const cut=await action("preview",{episodeId:"ep",clipId:"batchB",model});
    assert.equal(cut.status,200);assert.equal(cut.data.input.clip.incomingBoundary.reason,"explicit cut");
    manifest.boundaries[0].reason="new authored reason";put(base+"/episode.json",manifest);
    const stale=await action("run",{episodeId:"ep",clipId:"batchB",model,expectedHash:cut.data.inputHash,attemptId:randomUUID()});
    assert.equal(stale.status,409);assert.equal(requests.length,6);
    // Successful output capture uses the persisted pre-admission intent,
    // without a browser open or another generation request. Restart before
    // starting the worker, then verify archive-only and opt-in decisions.
    for(const id of ["auto","edited","changedSelection","manual"]){
        scene.shots.push({id:"shot_"+id,duration:4,characters:[]});
        scene.clips.push({id,shotIds:["shot_"+id]});
        put(base+"/prompts/"+id+".md",id);
    }
    put(sceneFile,scene);
    const autoIds=["auto","edited","changedSelection","manual"];
    const reviewed=await action("batch-preview",{episodeId:"ep",clipIds:autoIds.slice(0,3),model,selectIfUnchanged:true});
    assert.equal(reviewed.status,200,JSON.stringify(reviewed.data));
    assert.equal(reviewed.data.plan.requests.every((r:any)=>r.selectIfUnchanged?.selectionVersion),true);
    const submitted=await action("batch-run",reviewed.data.plan);
    assert.equal(submitted.status,201,JSON.stringify(submitted.data));
    const manualPreview=await action("preview",{episodeId:"ep",clipId:"manual",model});
    const manualRequest={episodeId:"ep",clipId:"manual",model,attemptId:randomUUID(),expectedHash:manualPreview.data.inputHash};
    const manualSubmitted=await action("run",manualRequest);assert.equal(manualSubmitted.status,201);
    const taskIds=[...submitted.data.rows.map((r:any)=>r.result.attempt.taskId),manualSubmitted.data.attempt.taskId];
    for(let i=0;i<300&&taskIds.some(id=>stores.tasks.get(id)?.status!=="succeeded");i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(taskIds.every(id=>stores.tasks.get(id)?.status==="succeeded"),true);
    assert.equal(requests.length,10);
    assert.equal(taskIds.every(id=>stores.tasks.folderCaptureIntent(id)?.state==="pending"),true);
    const autoBatch=batchHeaders.find(r=>r.prompt==="auto")!.id;
    assert.equal(batchManifests.get(autoBatch).segments.length,3);
    assert.equal(batchHeaders.filter(r=>r.id===autoBatch).length,3);
    journalAvailable=false;
    put(base+"/prompts/edited.md","A later creative change");
    const selections=readFolderProject(root).episodes.ep.selections;
    put(base+"/selections.json",{...selections,changedSelection:{file:"media/videos/original.mp4"}});
    // Simulate Backend shutdown after successful engine archive but before
    // any portable capture. No HTTP capture or repeat generation is used.
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    stopCaptureWorker=captureWorker.startCaptureWorker(20);
    for(let i=0;i<200&&taskIds.some(id=>["pending","blocked"].includes(stores.tasks.folderCaptureIntent(id)?.state??""));i++)await new Promise(r=>setTimeout(r,30));
    stopCaptureWorker();stopCaptureWorker=undefined;
    assert.deepEqual(taskIds.map(id=>stores.tasks.folderCaptureIntent(id)?.state),["selected","selection-skipped","selection-skipped","captured"]);
    await captureWorker.flushBatchReports();
    assert.ok(![...batchReports.keys()].some(k=>k.startsWith(autoBatch+"/")),"outage cannot report or rerun media");
    journalAvailable=true;
    for(let i=0;i<3;i++)await captureWorker.flushBatchReports();
    const autoReports=batchManifests.get(autoBatch).segments.map((row:any)=>batchReports.get(autoBatch+"/"+row.key)?.state);
    assert.deepEqual(autoReports,["written_back","selection_skipped","selection_skipped"]);
    assert.equal(requests.length,10);
    const newest=readFolderProject(root);
    assert.equal(newest.episodes.ep.prompts.edited,"A later creative change");
    assert.equal(newest.episodes.ep.selections.auto.takeId,reviewed.data.plan.requests[0].attemptId);
    assert.equal(newest.episodes.ep.selections.edited,undefined);
    assert.equal(newest.episodes.ep.selections.changedSelection.file,"media/videos/original.mp4");
    assert.equal(newest.episodes.ep.selections.manual,undefined);
    for(const id of autoIds){
        const takes=readFolderHistory(newest,"ep",id).takes;
        assert.equal(takes.length,1);assert.equal(takes[0].source,"execution");
        assert.deepEqual(fs.readFileSync(path.join(root,takes[0].file)),MP4);
    }
    // Settled skip cannot later select stale work after its creative input
    // returns to the original bytes; restarting is idempotent.
    put(base+"/prompts/edited.md","edited");
    captureWorker.settleCaptureIntents();
    assert.equal(readFolderProject(root).episodes.ep.selections.edited,undefined);
    assert.equal(requests.length,10);
    assert.equal((await action("run",{...manualRequest,selectIfUnchanged:{selectionVersion:manualPreview.data.selectionVersion}})).status,400);
    // A split racing an engine-preview round trip must either precede
    // portable admission or fail against an unresolved attempt. Hook the
    // mock engine response exactly in the unlocked preview window.
    const {previewFolderSplitClip,applyFolderSplitClip}=await import("../../../canvas-agent/dist/drama/folder-structure.js");
    const splitScene=JSON.parse(fs.readFileSync(path.join(root,sceneFile),"utf8"));
    for(const id of ["raceSplit","raceAdmission"]){
        splitScene.shots.push({id:id+"1",duration:3,characters:[]},{id:id+"2",duration:3,characters:[]});
        splitScene.clips.push({id,shotIds:[id+"1",id+"2"]});
        put(base+"/prompts/"+id+".md",id);
    }
    put(sceneFile,splitScene);
    const splitRequest=(id:string)=>({episodeId:"ep",clipId:id,afterShotId:id+"1",firstClipId:id+"A",secondClipId:id+"B",firstPrompt:"First",secondPrompt:"Second",boundaryReason:"explicit cut",reviewAcknowledged:true as const});
    const first=previewFolderSplitClip(root,splitRequest("raceSplit"));
    const firstRun=await action("preview",{episodeId:"ep",clipId:"raceSplit",model});
    nextModelInfo=()=>{applyFolderSplitClip(root,first);};
    const lost=await action("run",{episodeId:"ep",clipId:"raceSplit",model,expectedHash:firstRun.data.inputHash,attemptId:randomUUID()});
    assert.notEqual(lost.status,201);
    assert.equal(requests.length,10);
    const next=previewFolderSplitClip(root,splitRequest("raceAdmission"));
    const reviewedRun=await action("preview",{episodeId:"ep",clipId:"raceAdmission",model});
    failBeforeAdmission=true;
    const rejected=await action("run",{episodeId:"ep",clipId:"raceAdmission",model,expectedHash:reviewedRun.data.inputHash,attemptId:randomUUID()});
    assert.equal(rejected.status,400);
    assert.throws(()=>applyFolderSplitClip(root,next),/unresolved attempt|preview no longer matches/);
    assert.equal(readFolderHistory(readFolderProject(root),"ep","raceAdmission").attempts.length,1);
    assert.equal(requests.length,10);
    failBeforeAdmission=false;



    // Exact native tail transport, not an ordinary additional reference.
    // The source is a real synthetic two-color MP4, no inference involved.
    const {spawnSync}=await import("node:child_process");
    const {mediaToolPath}=await import("../engine-contract/media-tools.js");
    const synth=path.join(tmp,"synthetic.mp4");
    const encoded=spawnSync(mediaToolPath("ffmpeg"),["-y","-v","error","-f","lavfi","-i","color=c=red:s=64x64:r=12:d=0.5","-f","lavfi","-i","color=c=blue:s=64x64:r=12:d=0.5","-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0","-c:v","libx264","-pix_fmt","yuv420p",synth]);
    assert.equal(encoded.status,0,encoded.error?.message??encoded.stderr?.toString()??"FFmpeg exited without diagnostics");
    outputVideo=fs.readFileSync(synth);
    const tailScene=JSON.parse(fs.readFileSync(path.join(root,sceneFile),"utf8"));
    tailScene.shots.push({id:"tailParentShot",duration:4,characters:[]},{id:"tailChildShot",duration:4,characters:[{assetId:"hero",presentation:"visible"}]});
    tailScene.clips.push({id:"tailParent",shotIds:["tailParentShot"]},{id:"tailChild",shotIds:["tailChildShot"]});
    put(sceneFile,tailScene);put(base+"/prompts/tailParent.md","parent");put(base+"/prompts/tailChild.md","{{character:hero.identity}} continues.");
    const tailManifest=JSON.parse(fs.readFileSync(path.join(root,base+"/episode.json"),"utf8"));
    tailManifest.boundaries.push({from:"tailParent",to:"tailChild",tailFrame:true,motionContext:false,reason:"continue exact tail"});
    put(base+"/episode.json",tailManifest);
    const parentTarget={episodeId:"ep",clipId:"tailParent"},childTarget={episodeId:"ep",clipId:"tailChild"};
    const parentPlan=await action("preview",{...parentTarget,model});
    const parentReq={...parentTarget,model,attemptId:randomUUID(),expectedHash:parentPlan.data.inputHash,selectIfUnchanged:{selectionVersion:parentPlan.data.selectionVersion}};
    const parent=await action("run",parentReq);assert.equal(parent.status,201,JSON.stringify(parent.data));
    const parentId=parent.data.attempt.taskId;
    for(let i=0;i<300&&stores.tasks.get(parentId)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(parentId)?.status,"succeeded");
    captureWorker.settleCaptureIntents();
    assert.equal(stores.tasks.folderCaptureIntent(parentId)?.state,"selected");
    modelCounts=[0,1,2];
    const unsupported=await action("preview",{...childTarget,model});
    assert.match(unsupported.data.error,/no verified dedicated first_frame/);
    nativeTela=true;
    const childPlan=await action("preview",{...childTarget,model,size:"864x480"});
    assert.equal(childPlan.status,200,JSON.stringify(childPlan.data));
    assert.equal(childPlan.data.input.tailFrame.sourceTakeId,parentReq.attemptId);
    assert.equal(childPlan.data.input.tailFrame.slot,"first_frame");
    const {folderTailBasisMatches}=await import("@basketikun/canvas-agent/drama/folder-execution");
    assert.equal(folderTailBasisMatches(readFolderProject(root),childPlan.data.input),true);
    const childReq={...childTarget,model,size:"864x480",attemptId:randomUUID(),expectedHash:childPlan.data.inputHash,selectIfUnchanged:{selectionVersion:childPlan.data.selectionVersion}};
    put(base+"/prompts/tailParent.md","parent modified");
    assert.equal(folderTailBasisMatches(readFolderProject(root),childPlan.data.input),false);
    assert.notEqual((await action("run",childReq)).status,201);
    assert.equal(requests.length,11);
    put(base+"/prompts/tailParent.md","parent");
    const child=await action("run",childReq);assert.equal(child.status,201,JSON.stringify(child.data));
    const childId=child.data.attempt.taskId;
    for(let i=0;i<300&&stores.tasks.get(childId)?.status!=="succeeded";i++)await new Promise(r=>setTimeout(r,30));
    assert.equal(stores.tasks.get(childId)?.status,"succeeded",JSON.stringify(stores.tasks.get(childId)));
    const wire=requests.at(-1);
    assert.equal(wire.images.length,1);
    assert.equal(wire.prompt,"<Picture 1> continues.");
    assert.match(wire.first_frame,/^data:image\/png;base64,/);
    const wirePng=Buffer.from(wire.first_frame.split(",")[1],"base64");
    const {createHash}=await import("node:crypto"),sharp=(await import("sharp")).default;
    assert.equal(createHash("sha256").update(wirePng).digest("hex"),childPlan.data.input.tailFrame.artifactSha256);
    const pixels=await sharp(wirePng).removeAlpha().raw().toBuffer();
    assert.ok(pixels[2]>pixels[0],"last decoded picture is blue, not red");
    // Change predecessor before post-restart auto-adoption; archive the
    // successful child but never select outdated tail lineage.
    put(base+"/prompts/tailParent.md","parent modified after success");
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    captureWorker.settleCaptureIntents();
    assert.equal(stores.tasks.folderCaptureIntent(childId)?.state,"selection-skipped");
    const childHistory=readFolderHistory(readFolderProject(root),"ep","tailChild");
    assert.equal(childHistory.takes[0].actualReferences?.at(-1)?.slot,"first_frame");
    assert.equal(childHistory.takes[0].actualReferences?.at(-1)?.sha256,childPlan.data.input.tailFrame.artifactSha256);
    assert.equal(readFolderProject(root).episodes.ep.selections.tailChild,undefined);
    assert.equal((await action("run",childReq)).data.attempt.taskId,childId);
    assert.equal(requests.length,12);

    for(const id of ["lostManifestA","lostManifestB"]){
        tailScene.shots.push({id:"shot_"+id,duration:4,characters:[]});
        tailScene.clips.push({id,shotIds:["shot_"+id]});
        put(base+"/prompts/"+id+".md",id);
    }
    put(sceneFile,tailScene);
    const offline=await action("batch-preview",{episodeId:"ep",clipIds:["lostManifestA","lostManifestB"],model,selectIfUnchanged:true});
    assert.equal(offline.status,200,JSON.stringify(offline.data));
    journalAvailable=false;
    const offlineRun=await action("batch-run",offline.data.plan);
    assert.equal(offlineRun.status,201);
    const offlineIds=offlineRun.data.rows.map((r:any)=>r.result.attempt.taskId);
    for(let i=0;i<300&&offlineIds.some((id:string)=>stores.tasks.get(id)?.status!=="succeeded");i++)await new Promise(r=>setTimeout(r,30));
    assert.ok(offlineIds.every((id:string)=>stores.tasks.get(id)?.status==="succeeded"));
    const originalJournal=stores.tasks.get(offlineIds[0])!.input.folderBatchJournal as any;
    assert.ok(originalJournal?.binding.id);
    assert.ok(!stores.tasks.get(offlineIds[0])!.input.canvasBatch,"no invented gateway admission association");
    captureWorker.settleCaptureIntents();
    await captureWorker.flushBatchReports();
    assert.ok(!batchManifests.has(originalJournal.binding.id));
    journalAvailable=true;
    await shutdown();db.close();db=new BackendDatabase(path.join(tmp,"runtime.sqlite"));stores=createStores(db);await setup();
    for(let i=0;i<3;i++)await captureWorker.flushBatchReports();
    assert.deepEqual(batchManifests.get(originalJournal.binding.id).segments.map((r:any)=>batchReports.get(originalJournal.binding.id+"/"+r.key)?.state),["written_back","written_back"]);
    assert.equal(batchHeaders.filter(r=>r.id===originalJournal.binding.id).length,0);
    assert.equal(requests.length,14);
});

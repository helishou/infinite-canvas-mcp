import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {BackendDatabase} from "./db.js";
import {BackendEventBus} from "./events.js";
import {EpisodeProductionService} from "./drama/production.js";
import {emptyEpisodeProduction} from "@basketikun/canvas-agent/drama/production-contract";
import {directorHash,projectDirector,withoutDirectorProjection} from "./drama/director.js";
import {h3Prompt} from "../tests/h3-prompt.js";
import {registerDramaProductionRoutes} from "./server/drama-production-routes.js";
import {registerBackendMcpHttpRoutes} from "./mcp.js";
import {recordHostedRunNotice,publishHostedRunNotice} from "./drama/hosted-run-notices.js";

test("HTTP MCP controls one unpublished episode; blocked/completed SSE replay resumes from a durable run-scoped cursor",async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"mcp-hosted-run-")), db=new BackendDatabase(path.join(root,"db.sqlite"));
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    const bus=new BackendEventBus(),svc=new EpisodeProductionService(db,bus,root,false,()=>{});
    db.upsertCanvasFolder({id:"D",name:"D",isDrama:true,createdAt:new Date().toISOString()});
    db.createCanvasProject({id:"cv",nodes:[{id:"H",type:"minimax-h3",metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",
        segments:[{id:"C",prompt:h3Prompt("shot"),duration:5,taskMode:"t2v",productionClipProjection:{targetId:"G",sourceHash:"s"}}]}}],connections:[]});
    db.upsertDramaEpisode({id:"ep",dramaId:"D",episodeNumber:1,title:"E",synopsis:"",canvasId:"cv"});
    const data=emptyEpisodeProduction(), source={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,
        ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
        character_registry:[],subject_registry:[],scene_registry:[{id:"room",name:"room"}],script_scenes:[{id:"scene",scene_id:"room",scene_name:"room",text:"test",beat_ids:["beat"]}],asset_plan:[],
        shots:[{id:"S",source_scene_id:"scene",scene_id:"room",story_beat_ids:["beat"],timeline_id:"main",story_order:0,duration_frames:120,visual:"shot",camera:{framing:"MS",attention_subject_ids:[]},subject_usages:[],utterance_refs:[]}],
        segments:[{id:"G",timeline_id:"main",shot_ids:["S"],mode:"T2VA"}]};
    data.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},source,executionAuthorized:false,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],workflow:{},boundaries:[],assets:{},shotInputs:{}};
    projectDirector(data);db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES('ep',0,?,NULL,0,?)").run(JSON.stringify(withoutDirectorProjection(data)),new Date().toISOString());
    const app=express();app.use(express.json());app.get("/plugins/mcp",(_,res)=>res.json({ok:true,declarations:[]}));app.post("/mcp/observability/events",(_,res)=>res.json({ok:true}));
    registerDramaProductionRoutes(app,svc,undefined,undefined,bus);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const port=(server.address() as {port:number}).port,url="http://127.0.0.1:"+port, routes=registerBackendMcpHttpRoutes(app,{url,token:"test",port,origins:[]});
    const client=new Client({name:"hosted-test",version:"1"});
    t.after(async()=>{await client.close();await routes.closeAll();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp?profile=production")));
    const call=async(name:string,args:Record<string,unknown>)=>{const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r.content).slice(0,900));return JSON.parse((r.content as {text:string}[])[0].text);};
    const who={kind:"episode",id:"ep",runId:"run"}, input={...who,idempotencyKey:"single",expectedRevision:0,targets:[],scope:"episode_clips",forceRegenerate:true,autoRender:false};
    const first=await call("production_start_run",input);assert.equal(first.run.version,0);assert.deepEqual(first.run.hosted.clips.map((x:any)=>x.targetId),["G"]);
    const expected="/drama/episodes/ep/production/batches/run/events";assert.equal(first.run.eventStream,expected);
    assert.equal((await call("production_start_run",input)).run.runId,"run");
    assert.equal((await call("production_pause_run",who)).run.status,"paused");assert.equal((await call("production_resume_run",who)).run.status,"pending");
    // Real MCP/HTTP/SQLite; this isolated transport test drives authoritative states without generating any video.
    const abort=new AbortController(), opened=await fetch(url+expected,{headers:{Accept:"text/event-stream"},signal:abort.signal});
    assert.equal(opened.status,200);const reader=opened.body!.getReader();await reader.read();const decoder=new TextDecoder();
    const other=recordHostedRunNotice(db.db,null,{episodeId:"foreign",runId:"run",status:"succeeded",hosted:{clips:[]}});publishHostedRunNotice(bus,other);
    svc.mutateHosted("ep","run",(h,b)=>{h.clips[0].status="blocked";h.clips[0].reason="missing";h.clips[0].retryable=true;b.status="failed";return true;});
    const blockedText=decoder.decode((await reader.read()).value);assert.match(blockedText,/production.hosted.notice/);assert.doesNotMatch(blockedText,/foreign/);
    const match=/^data: (.+)$/m.exec(blockedText);assert.ok(match);const blocked=JSON.parse(match[1]);assert.equal(blocked.type,"blocked");assert.deepEqual(blocked.blockedTargetIds,["G"]);
    abort.abort();await reader.cancel().catch(()=>{});
    const after=await call("production_get_batch",{...who,afterEvent:0});assert.equal(after.noticePage.events.length,1);assert.equal(after.run.hosted.clips[0].reason,"missing");
    const retry=await call("production_retry_run_step",{...who,operationId:"retry-one",step:{kind:"clip",targetId:"G"}});assert.equal(retry.run.status,"pending");
    svc.mutateHosted("ep","run",(h,b)=>{h.clips[0].status="succeeded";h.clips[0].storageKey="video:exact";b.status="succeeded";return true;});
    const reconnected=await fetch(url+expected,{headers:{Accept:"text/event-stream","Last-Event-ID":String(blocked.cursor)}});const reader2=reconnected.body!.getReader();let next="";
    while(!next.includes("data: "))next+=decoder.decode((await reader2.read()).value);
    const completed=JSON.parse(/^data: (.+)$/m.exec(next)![1]);assert.equal(completed.type,"completed");assert.ok(completed.cursor>blocked.cursor);assert.doesNotMatch(next,/"blockedTargetIds":\["G"\]|foreign/);await reader2.cancel();
    const done=await call("production_get_batch",{...who,afterEvent:blocked.cursor});assert.equal(done.run.hosted.clips[0].storageKey,"video:exact");assert.deepEqual(done.noticePage.events.map((x:any)=>x.type),["completed"]);
    const nextRun={...input,runId:"second",idempotencyKey:"second"};await call("production_start_run",nextRun);const cancelled=await call("production_cancel_run",{...who,runId:"second"});assert.equal(cancelled.run.status,"cancelled");
    assert.equal((await fetch(url+expected+"?after=oops")).status,400);
});

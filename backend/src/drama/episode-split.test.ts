import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import express from "express";
import { once } from "node:events";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { BackendDatabase } from "../db.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { directorHash, withoutDirectorProjection } from "./director.js";
import { applyEpisodeSplit, previewEpisodeSplit } from "./episode-split.js";
import { findVerifiedInheritedClip } from "./clip-inheritance.js";
import { segmentExecutionTargets } from "./segment-execution.js";
import { EpisodeProductionService } from "./production.js";

const now="2026-12-30T00:00:00Z";
const digest=(value:Buffer|string)=>createHash("sha256").update(value).digest("hex");
function fixture(t:test.TestContext){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"episode-split-")),db=new BackendDatabase(path.join(dir,"db.sqlite")); t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  db.upsertCanvasFolder({id:"d",name:"Drama",isDrama:true,createdAt:now});
  const prose="甲进门。乙离开。",source:any={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,subject_registry:[],character_registry:[],asset_plan:[],asset_cards:[],scene_registry:[{id:"room1",name:"甲"},{id:"room2",name:"乙"}],
    script_scenes:[{id:"scene1",scene_id:"room1",scene_name:"第一场",text:"甲进门。"},{id:"scene2",scene_id:"room2",scene_name:"第二场",text:"乙离开。"}],
    shots:[{id:"shot1",source_scene_id:"scene1",scene_id:"room1",duration_frames:96,timeline_id:"main",story_order:0,sourceQuote:"甲进门。",sourceAnchor:{unit:"utf16",start:0,end:4,sourceDigest:digest(prose)}},{id:"shot2",source_scene_id:"scene2",scene_id:"room2",duration_frames:96,timeline_id:"main",story_order:1,sourceQuote:"乙离开。",sourceAnchor:{unit:"utf16",start:4,end:8,sourceDigest:digest(prose)}}],
    utterances:[],segments:[{id:"seg1",shot_ids:["shot1"],mode:"Ref2VA"},{id:"seg2",shot_ids:["shot2"],mode:"Ref2VA"}],ledger:{contract_version:2,timelines:[{id:"main",start_frame:0}],facts:[],initial:[],events:[],requirements:[],coverage:[]}};
  const draft=emptyEpisodeProduction();draft.director={schemaVersion:1,source,sourceHash:directorHash(source),sourceValidator:{kind:"canvas-bundled-source-validator",formatVersion:1,manifestHash:"a".repeat(64)},modules:{},artifacts:[],assets:{},shotInputs:{shot1:{assetIds:[],keyframePolicy:"none"},shot2:{assetIds:[],keyframePolicy:"none"}},boundaries:[{from:"seg1",to:"seg2",tailFrame:true,motionContext:false,reason:"old"}],executionAuthorized:false,unresolved:[],workflow:{}};
  db.createCanvasProject({id:"p",nodes:[],connections:[]});db.upsertDramaEpisode({id:"ep",dramaId:"d",episodeNumber:1,title:"Original",synopsis:"",sourceText:prose,fullPlot:prose,canvasId:"p"});
  db.upsertDramaEpisode({id:"later",dramaId:"d",episodeNumber:2,title:"Later",synopsis:""});
  const json=JSON.stringify(withoutDirectorProjection(draft));db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES('ep',3,?,?,1,?)").run(json,json,now);db.db.prepare("INSERT INTO episode_production_versions VALUES('ep',1,'director',?,'{}',?)").run(json,now);
  const nodes:any[]=[];
  for(let i=1;i<=2;i++) {
    const storageKey="video:"+i,filePath=path.join(dir,i+".mp4"),bytes=Buffer.from("video archive "+i),sha256=digest(bytes),nodeId="n"+i,segmentId="pseg"+i;
    fs.writeFileSync(filePath,bytes);db.upsertMediaFile({storageKey,filePath,mimeType:"video/mp4",bytes:bytes.length,width:1,height:1,durationMs:4111,createdAt:now,sha256});
    const task=db.createTask("task"+i,"canvas-video",{projectId:"p",nodeId,segmentId},{}),out={storageKey,mimeType:"video/mp4",sha256};
    const log=db.createGenerationLog({projectId:"p",nodeId,segmentId,status:"success",runtimeTaskId:task.id,platform:"tela",references:[],inputCounts:{},outputs:[out],startedAt:now,durationMs:1000,params:{submission:{sourceHash:draft.director.sourceHash,shotSnapshot:{targetId:"seg"+i,shots:[{id:"shot"+i}]}}}});
    db.updateTask(task.id,{status:"succeeded",result:{media:[out]}});
    nodes.push({id:nodeId,type:"minimax-h3:video",title:"node "+i,position:{x:0,y:i*2500},width:620,height:480,metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",productionSceneId:"scene"+i,segments:[{id:segmentId,productionClipProjection:{targetId:"seg"+i,sourceHash:draft.director.sourceHash},sourceShotId:"shot"+i,storyboardShots:[{id:"shot"+i,duration:4}],duration:4,status:"success",prompt:"keep exact authored prompt "+i,referenceBindings:[],referenceOrder:[],resultStorageKey:storageKey,generationLogId:log.id,results:[{storageKey,generationLogId:log.id,taskId:task.id}],tailFrameContinuation:i===1}]}});
  }
  db.applyCanvasProjectOperations("p",0,nodes.map(node=>({type:"add_node",id:node.id,nodeType:node.type,title:node.title,position:node.position,width:node.width,height:node.height,metadata:node.metadata})),{runtimeWrite:true});
  const stored=db.getCanvasProject("p")!;
  return {db,dir,source,draft,json,nodes,stored};
}
const splitRequest={afterTargetIds:["seg1"],titles:["First","Second"]};
test("split partitions formal source and preserves selected archive without rewriting logs or creating inference",t=>{
  const f=fixture(t);
  f.db.setEpisodeFinalResource("ep",{storageKey:"video:1",stale:false});
  const beforeTasks=f.db.listTasks().length,previousLogs=f.db.listGenerationLogs({projectId:"p"}).map(l=>l.id).sort();
  const preview=previewEpisodeSplit(f.db,"ep",splitRequest);
  assert.deepEqual(preview.blockedIssues,[],JSON.stringify(preview)); assert.equal(preview.predictedNewVideoGenerations,0);
  const result=applyEpisodeSplit(f.db,"ep",{...splitRequest,operationId:"split",expectedPlanHash:preview.planHash});
  assert.deepEqual(result.groups.map(g=>g.targetIds),[["seg1"],["seg2"]]);
  assert.deepEqual(f.db.listDramaEpisodes("d").map(e=>[e.id,e.episodeNumber,e.sourceText]),[["ep",1,"甲进门。"],[result.groups[1].episodeId,2,"乙离开。"],["later",3,""]]);
  const id=result.groups[1].episodeId,ep=f.db.getDramaEpisode(id)!,production=new EpisodeProductionService(f.db,undefined,f.dir,false,()=>{});
  assert.deepEqual(production.get("ep").draft.director!.source.segments,[f.source.segments[0]]);
  assert.deepEqual(production.get(id).draft.director!.source.segments,[f.source.segments[1]]);
  const current=segmentExecutionTargets(f.db.getCanvasProject(ep.canvasId!)!.nodes,{kind:"episode",id}).get("seg2")!;
  assert.equal(current.clip.tailFrameContinuation,false);assert.equal(segmentExecutionTargets(f.db.getCanvasProject("p")!.nodes,{kind:"episode",id:"ep"}).get("seg1")!.clip.tailFrameContinuation,false);
  assert.equal(f.db.db.prepare("SELECT storage_key FROM clip_video_versions WHERE episode_id='ep' AND clip_id='final:ep' AND kind='final'").get()?.storage_key,"video:1");
  assert.equal(current.clip.prompt,"keep exact authored prompt 2");assert.equal(current.clip.resultStorageKey,"video:2");
  const proof=findVerifiedInheritedClip(f.db,{episodeId:id,projectId:ep.canvasId!,nodeId:current.nodeId,segmentId:current.segmentId,targetId:"seg2",storageKey:"video:2",generationLogId:String(current.clip.generationLogId)});
  assert.ok(proof);
  assert.equal(f.db.listTasks().length,beforeTasks);assert.deepEqual(f.db.listGenerationLogs({projectId:"p"}).map(l=>l.id).sort(),previousLogs);
  assert.equal(f.db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id='ep' AND version=1").get()?.snapshot_json,f.json);
  assert.equal(applyEpisodeSplit(f.db,"ep",{...splitRequest,operationId:"split",expectedPlanHash:preview.planHash}).replayed,true);
  assert.equal(f.db.listDramaEpisodes("d").length,3);
});
test("split preview protects active tasks, stale baseline and atomic rollback",t=>{
  const f=fixture(t);f.db.createTask("active","canvas-video",{projectId:"p",nodeId:"n1",segmentId:"pseg1"},{});
  const blocked=previewEpisodeSplit(f.db,"ep",splitRequest);assert.ok(blocked.blockedIssues.length);
  assert.throws(()=>applyEpisodeSplit(f.db,"ep",{...splitRequest,operationId:"active-split",expectedPlanHash:blocked.planHash}),/未执行/);
  f.db.updateTask("active",{status:"cancelled"});const p=previewEpisodeSplit(f.db,"ep",splitRequest);assert.deepEqual(p.blockedIssues,[]);
  f.db.db.exec("CREATE TEMP TRIGGER should_rollback BEFORE INSERT ON clip_media_inheritances BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  assert.throws(()=>applyEpisodeSplit(f.db,"ep",{...splitRequest,operationId:"rollback",expectedPlanHash:p.planHash}),/fixture rollback/);
  assert.deepEqual(f.db.listDramaEpisodes("d").map(e=>[e.id,e.episodeNumber]),[["ep",1],["later",2]]);
  assert.equal(f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()?.draft_json,f.json);
  f.db.db.exec("DROP TRIGGER should_rollback");
  f.db.updateDramaEpisode("later",{title:"new title"});assert.throws(()=>applyEpisodeSplit(f.db,"ep",{...splitRequest,operationId:"stale",expectedPlanHash:p.planHash}),/预览已变化/);
});

test("split preview blocks foreign receipts",t=>{
  const f=fixture(t);
  const log=f.db.listGenerationLogs({projectId:"p"}).find(l=>l.nodeId==="n2")!;
  f.db.db.prepare("UPDATE generation_logs SET project_id='foreign' WHERE id=?").run(log.id);
  const invalid=previewEpisodeSplit(f.db,"ep",splitRequest);
  assert.ok(invalid.blockedIssues.some(x=>x.includes("原始生成日志归属错误")));
});

test("HTTP split preview/apply binds exact formal selection and idempotent replay",async t=>{
  const f=fixture(t),app=express();app.use(express.json());
  registerDramaProductionRoutes(app,new EpisodeProductionService(f.db,undefined,f.dir,false,()=>{}));
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/drama/episodes/ep/production/`;
  const post=(url:string,input:object)=>fetch(base+url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
  assert.equal((await post("split-preview",{...splitRequest,extra:"untrusted"})).status,400);
  const result=await post("split-preview",splitRequest);assert.equal(result.status,200,await result.clone().text());
  const preview=await result.json();assert.equal(preview.predictedNewVideoGenerations,0);assert.deepEqual(preview.blockedIssues,[]);
  const appliedRequest={...splitRequest,expectedPlanHash:preview.planHash,operationId:"http-split"};
  assert.equal((await post("split",{...appliedRequest,expectedPlanHash:"a".repeat(64)})).status,409);
  const apply=await post("split",appliedRequest);assert.equal(apply.status,200,await apply.clone().text());assert.equal((await apply.json()).applied,true);
  const replay=await post("split",appliedRequest);assert.equal(replay.status,200);assert.equal((await replay.json()).replayed,true);
});
test("split preview refuses a local reference to an omitted moved-scene node",t=>{
  const f=fixture(t);
  f.db.applyCanvasProjectOperations("p",undefined,[{type:"add_node",id:"local-scene1",nodeType:"image",title:"local picture",position:{x:0,y:0},metadata:{productionSceneId:"scene1"}},{type:"update_h3_segment",nodeId:"n2",segmentId:"pseg2",patch:{referenceBindings:[{sourceProjectId:"p",sourceNodeId:"local-scene1"}]}}],{runtimeWrite:true});
  const preview=previewEpisodeSplit(f.db,"ep",splitRequest);
  assert.ok(preview.blockedIssues.some(x=>x.includes("本地参考节点：local-scene1")),JSON.stringify(preview.blockedIssues));
});

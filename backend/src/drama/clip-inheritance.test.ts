import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { once } from "node:events";
import { BackendDatabase } from "../db.js";
import { canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { applyMediaInheritance, findVerifiedInheritedClip, previewMediaInheritance } from "./clip-inheritance.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { EpisodeProductionService } from "./production.js";

const now = "2026-12-30T00:00:00Z";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const source = (ids:string[]) => ({version:2,prompt_assembly:{version:2},shots:ids.map(id=>({id:"shot-"+id,duration_frames:96})),segments:ids.map(id=>({id,shot_ids:["shot-"+id],duration:4,mode:"Ref2VA"}))});
const draft = (ids:string[]) => {const value=source(ids);return {director:{source:value,sourceHash:digest(canonicalProduction(value))}};};
function fixture(t:test.TestContext) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"ic-inherit-")), db=new BackendDatabase(path.join(root,"db.sqlite"));
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"drama",name:"Drama",isDrama:true,createdAt:now});
    db.upsertCanvasFolder({id:"foreign",name:"Foreign",isDrama:true,createdAt:now});
    for(const [idx,id,ids,drama] of [[1,"orig",["kept"],"drama"],[2,"dest",["moved","local"],"drama"],[3,"other",["unrelated"],"drama"],[1,"external",["moved"],"foreign"]] as const) {
        const d=draft([...ids]);
        db.createCanvasProject({id:"c-"+id,title:id,nodes:[],connections:[]});
        db.upsertDramaEpisode({id,dramaId:drama,episodeNumber:idx,title:id,synopsis:"",canvasId:"c-"+id});
        db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run(id,1,JSON.stringify(d),1,now);
    }
    const old=draft(["kept","moved","local"]);
    db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES(?,?,?,?,?,?)").run("orig",4,"director",JSON.stringify(old),"{}",now);
    const select = (id:string,storageKey:string,logId:string,taskId:string)=>({id:"physical-"+id,productionClipProjection:{targetId:id},sourceShotId:"shot-"+id,status:"success",resultStorageKey:storageKey,generationLogId:logId,results:[{storageKey,generationLogId:logId,taskId}],duration:4,prompt:"authored"});
    const addLog = (id:string,episode:string,originalTarget:string) => {
        const key="video:"+id, taskId="task-"+id, pathName=path.join(root,id+".mp4"), bytes=Buffer.from("archived "+id);
        fs.writeFileSync(pathName,bytes);
        const sha256=digest(bytes), output={storageKey:key,mimeType:"video/mp4",sha256};
        db.upsertMediaFile({storageKey:key,filePath:pathName,mimeType:"video/mp4",bytes:bytes.length,width:1,height:1,durationMs:4170,createdAt:now,sha256});
        const projectId="c-"+episode,nodeId="node-"+episode,segmentId="physical-"+id;
        const task=db.createTask(taskId,"canvas-video",{projectId,nodeId,segmentId},{});
        const log=db.createGenerationLog({projectId,nodeId,segmentId,runtimeTaskId:task.id,status:"success",platform:"tela",references:[],inputCounts:{},startedAt:now,durationMs:1000,outputs:[output],params:{submission:{shotSnapshot:{targetId:originalTarget,shots:[{id:"shot-"+originalTarget}]}}}});
        db.updateTask(task.id,{status:"succeeded",result:{media:[output]}});
        return {key,logId:log.id,taskId,pathName,sha256};
    };
    const foreign=addLog("moved","orig","moved"), local=addLog("local","dest","local");
    const node={id:"node-dest",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"dest",segments:[select("moved",foreign.key,foreign.logId,foreign.taskId),select("local",local.key,local.logId,local.taskId)]}};
    db.db.prepare("INSERT INTO canvas_nodes(project_id,node_id,ordinal,node_json) VALUES(?,?,?,?)").run("c-dest","node-dest",0,JSON.stringify(node));
    const addr={episodeId:"dest",projectId:"c-dest",nodeId:"node-dest",segmentId:"physical-moved",targetId:"moved",storageKey:foreign.key,generationLogId:foreign.logId};
    return {root,db,foreign,local,addr,node,old};
}
const req={sourceEpisodeId:"orig",sourceVersion:4};
function apply(f:ReturnType<typeof fixture>,operationId="inherit") {
    const p=previewMediaInheritance(f.db,"dest",req);return applyMediaInheritance(f.db,"dest",{...req,operationId,expectedPlanHash:p.planHash});
}
test("real SQLite: exact cross-canvas archive proof, local video preserved, replay and no log mutation",t=>{
    const f=fixture(t); const p=previewMediaInheritance(f.db,"dest",req);
    assert.deepEqual(p.entries.map(x=>x.status),["inheritable","local"],JSON.stringify(p));
    assert.equal(p.inheritanceCount,1);assert.equal(findVerifiedInheritedClip(f.db,f.addr),null);
    const log=f.db.getGenerationLog(f.foreign.logId);
    const row=f.db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id='c-dest'").get();
    const a=applyMediaInheritance(f.db,"dest",{...req,operationId:"inherit",expectedPlanHash:p.planHash});
    assert.equal(a.replayed,false);
    assert.equal(findVerifiedInheritedClip(f.db,f.addr)?.sha256,f.foreign.sha256);
    assert.equal(applyMediaInheritance(f.db,"dest",{...req,operationId:"inherit",expectedPlanHash:p.planHash}).replayed,true);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM clip_media_inheritances").get()?.n,1);
    assert.deepEqual(f.db.getGenerationLog(f.foreign.logId),log);
    assert.deepEqual(f.db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id='c-dest'").get(),row);
    assert.throws(()=>applyMediaInheritance(f.db,"dest",{...req,operationId:"inherit",expectedPlanHash:"bad"}),/操作标识/);
    assert.throws(()=>previewMediaInheritance(f.db,"external",req),/同剧目/);
});
test("recovery rejects a forged log, unretired source, ambiguous target, damaged media and stale plan atomically",t=>{
    const f=fixture(t); const original=f.db.getGenerationLog(f.foreign.logId)!;
    f.db.updateGenerationLog(f.foreign.logId,{params:{submission:{shotSnapshot:{targetId:"unrelated"}}}});
    assert.equal(previewMediaInheritance(f.db,"dest",req).blockedCount,1);
    assert.throws(()=>apply(f),/不可核验/);
    f.db.updateGenerationLog(f.foreign.logId,{params:original.params});
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='orig'").run(JSON.stringify(f.old));
    assert.equal(previewMediaInheritance(f.db,"dest",req).blockedCount,1);
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='orig'").run(JSON.stringify(draft(["kept"])));
    const p=previewMediaInheritance(f.db,"dest",req);
    fs.writeFileSync(f.foreign.pathName,Buffer.from("archived xxxxx"));
    assert.equal(previewMediaInheritance(f.db,"dest",req).blockedCount,1);
    assert.throws(()=>applyMediaInheritance(f.db,"dest",{...req,operationId:"stale",expectedPlanHash:p.planHash}),/预览已变化/);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM clip_media_inheritances").get()?.n,0);
    fs.writeFileSync(f.foreign.pathName,Buffer.from("archived moved"));
    apply(f);
    assert.ok(findVerifiedInheritedClip(f.db,f.addr));
    fs.writeFileSync(f.foreign.pathName,Buffer.from("archived xxxxx"));
    assert.equal(findVerifiedInheritedClip(f.db,f.addr),null);
});
test("HTTP recovery preview/apply works, validates schema and rejects stale plan",async t=>{
    const f=fixture(t);const app=express();app.use(express.json());
    registerDramaProductionRoutes(app,new EpisodeProductionService(f.db,undefined,f.root,false,()=>{}));
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/drama/episodes/dest/production/media-inheritance`;
    const post=(url:string,input:object)=>fetch(base+url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
    const response=await post("/preview",req);assert.equal(response.status,200);const p=await response.json();assert.equal(p.inheritanceCount,1);
    assert.equal((await post("/apply",{...req,expectedPlanHash:"f".repeat(64),operationId:"stale"})).status,409);
    const saved=await post("/apply",{...req,expectedPlanHash:p.planHash,operationId:"http"});assert.equal(saved.status,200,await saved.clone().text());
    assert.equal((await saved.json()).applied,true);assert.ok(findVerifiedInheritedClip(f.db,f.addr));
    assert.equal((await post("/preview",{...req,forgedSha256:"fake"})).status,400);
});

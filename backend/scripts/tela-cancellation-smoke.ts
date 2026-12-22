// Contract smoke across both real services. Build comfyui2api first; from backend run:
// node --import tsx --test scripts/tela-cancellation-smoke.ts
// Only Tela is simulated; both services use temporary SQLite, loopback and fixture keys.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import express from "express";
import { BackendDatabase } from "../src/db.ts";
import { createStores } from "../src/stores/index.ts";
import { BackendEventBus } from "../src/events.ts";
import { CanvasVideoDispatcher } from "../src/canvas/video-dispatcher.ts";
import { registerTaskLifecycleHttpRoutes } from "../src/server/task-lifecycle-http-routes.ts";
import { canvasTaskActionPath } from "@basketikun/canvas-agent/generation-api";
import { createEngine } from "../../comfyui2api/dist/server/engine.js";
import { createEngineServer } from "../../comfyui2api/dist/server/http.js";

test("real Canvas HTTP → real gateway SQLite → original mocked Tela",async t=>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"cancel-e2e-"));
    const trace:string[]=[];
    let mode="queued", seq=0;
    const status=new Map<string,string>();
    const native=http.createServer((req,res)=>{
        trace.push(req.method+" "+req.url);
        const json=(s:number,o:unknown)=>res.writeHead(s,{"content-type":"application/json"}).end(JSON.stringify(o));
        if(req.headers.authorization!=="Bearer native-key") return json(401,{});
        if(req.method==="POST"&&req.url==="/v1/videos"){req.resume();const id="native-"+(++seq);status.set(id,mode);return json(202,{id,status:mode});}
        const id=req.url?.slice("/v1/videos/".length).split("/")[0]??"";
        if(!status.has(id))return json(404,{});
        if(req.method==="DELETE"){if(status.get(id)!=="queued")return json(409,{});status.delete(id);return json(200,{id,object:"video.deleted",deleted:true});}
        if(req.url?.endsWith("/content")) return res.writeHead(200,{"content-type":"video/mp4"}).end(Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex"));
        return json(200,{id,status:status.get(id)});
    });
    const start=async (s:http.Server)=>{s.listen(0,"127.0.0.1");await once(s,"listening");return "http://127.0.0.1:"+(s.address() as {port:number}).port;};
    const nativeUrl=await start(native);
    const gateway=createEngine({dirs:{dataDir:path.join(temp,"gateway")},tela:{url:nativeUrl,key:"native-key"}});
    const gatewayHttp=createEngineServer(gateway,{token:"gw-key"}),gwUrl=await start(gatewayHttp);
    const db=new BackendDatabase(path.join(temp,"canvas.sqlite"));const stores=createStores(db),events=new BackendEventBus();
    stores.settings.set("ai.config",{channels:[{id:"ch1",kind:"api",baseUrl:gwUrl,apiKey:"gw-key",models:[{name:"tela-h3",capability:"video"}]}]});
    const dispatcher=new CanvasVideoDispatcher(stores,{getConfig:()=>({fields:[]})} as never,{} as never);
    const app=express();app.use(express.json());registerTaskLifecycleHttpRoutes(app,{db,stores,events,deps:{cancelTask:task=>dispatcher.cancel(task.id)}});
    const canvas=http.createServer(app),canvasUrl=await start(canvas);
    t.after(async()=>{gateway.close();for(const s of [canvas,gatewayHttp,native]){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}db.close();fs.rmSync(temp,{force:true,recursive:true});});
    const until=async(f:()=>boolean)=>{for(let i=0;i<320;i++){if(f())return;await sleep(20);}throw Error("timeout: "+JSON.stringify({trace,states:stores.tasks.list({limit:3}).map(x=>[x.status,x.error])}));};
    for(mode of ["queued","in_progress"]){
        const local=dispatcher.start({model:"ch1::tela-h3",prompt:"synthetic",seconds:"4",size:"864x480",clientTaskId:"local-"+mode}).taskId;
        await until(()=>stores.tasks.events(local).some(x=>x.type==="engine_submitted")&&status.has("native-"+(mode==="queued"?1:2)));
        const response=await fetch(canvasUrl+canvasTaskActionPath(local,"cancel"),{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
        const stopped=await response.json();assert.equal(response.status,200,JSON.stringify(stopped));assert.equal(stopped.task.status,"cancelled");
        const expected=mode==="queued"?"confirmed":"running_not_interruptible";
        await until(()=>stores.tasks.events(local).some(e=>e.payload.state===expected));
        assert.equal(stores.tasks.get(local)?.status,"cancelled");
        if(mode==="in_progress"){
            const remote=stores.tasks.events(local).find(x=>x.type==="engine_submitted")!.payload.engineTaskId as string;
            assert.equal(gateway.tasks.get(remote)?.status,"running");
            status.set("native-2","completed");
            await until(()=>gateway.tasks.get(remote)?.status==="succeeded");
            await dispatcher.restoreParked(stores.tasks.get(local)!,true);
            assert.equal(stores.tasks.get(local)?.result?.originalEngineStatus,"succeeded");
            assert.equal(stores.tasks.get(local)?.result?.media,undefined);
        }
    }
    assert.deepEqual(trace.filter(x=>x.startsWith("DELETE ")),["DELETE /v1/videos/native-1","DELETE /v1/videos/native-2"]);
    assert.equal(trace.filter(x=>x==="POST /v1/videos").length,2);
    console.log("two original fixture submissions; "+trace.join(", "));
});
test("Canvas can stop a running video before its dedicated Tela process exits", {skip:process.platform==="win32"}, async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-private-tela-"));
    const keys=["COMFYUI2API_LAUNCH_TELA_EXE","COMFYUI2API_LAUNCH_TELA_ARGS","COMFYUI2API_LAUNCH_ON_DEMAND","COMFYUI2API_TELA_SHARED","COMFYUI2API_TELA_API_KEY","TELA_API_KEY"];
    const before=keys.map(k=>[k,process.env[k]] as const);
    const start=async(s:http.Server)=>{s.listen(0,"127.0.0.1");await once(s,"listening");return "http://127.0.0.1:"+(s.address() as {port:number}).port;};
    const stop=(s:http.Server)=>new Promise<void>(r=>{s.close(()=>r());s.closeAllConnections();});
    const address=async()=>{const s=http.createServer();const url=await start(s);await stop(s);return url;};
    const tela=await address(),comfy=await address(),exe=path.join(dir,"tela");
    fs.symlinkSync(process.execPath,exe);
    fs.writeFileSync(path.join(dir,"serve"),`const http=require("node:http"),fs=require("node:fs");
let submitted=false;const path="trace";
const record=x=>fs.appendFileSync(path,x+"\\n");
const s=http.createServer((q,r)=>{
 const json=(code,body)=>r.writeHead(code,{"content-type":"application/json"}).end(JSON.stringify(body));
 if(q.url==="/health")return json(200,{ok:true,ready:true,jobs_queued:0,jobs_in_progress:submitted?1:0});
 if(q.headers.authorization!=="Bearer "+process.env.TELA_API_KEY)return json(401,{});
 record(q.method+" "+q.url);
 if(q.method==="POST"&&q.url==="/v1/videos"){q.resume();submitted=true;return json(202,{id:"native-running"});}
 if(q.url!=="/v1/videos/native-running")return json(404,{});
 if(q.method==="DELETE")return json(409,{error:{message:"cannot delete while in_progress"}});
 return json(200,{id:"native-running",status:"in_progress"});});
s.listen(Number(process.argv[process.argv.indexOf("--listen")+1].split(":").at(-1)),"127.0.0.1");
process.on("SIGTERM",()=>{record("TERM");const timer=setInterval(()=>{if(fs.existsSync("allow-exit")){clearInterval(timer);record("EXIT");process.exit(0);}},10);});
setInterval(()=>{if(fs.existsSync("cleanup"))process.exit(0);},50);`);
    for(const k of keys)delete process.env[k];
    process.env.COMFYUI2API_LAUNCH_TELA_EXE=exe;process.env.COMFYUI2API_LAUNCH_ON_DEMAND="1";
    const gateway=createEngine({dirs:{dataDir:path.join(dir,"gw")},comfyUrl:comfy,tela:{url:tela}});
    const gw=createEngineServer(gateway,{token:"gw-fixture"}),url=await start(gw);
    const db=new BackendDatabase(path.join(dir,"canvas.sqlite")),stores=createStores(db),events=new BackendEventBus();
    stores.settings.set("ai.config",{channels:[{id:"ch1",kind:"api",baseUrl:url,apiKey:"gw-fixture",models:[{name:"tela-h3",capability:"video"}]}]});
    const dispatcher=new CanvasVideoDispatcher(stores,{getConfig:()=>({fields:[]})} as never,{} as never);
    const app=express();app.use(express.json());registerTaskLifecycleHttpRoutes(app,{db,stores,events,deps:{cancelTask:task=>dispatcher.cancel(task.id)}});
    const canvas=http.createServer(app),base=await start(canvas);
    t.after(async()=>{fs.writeFileSync(path.join(dir,"cleanup"),"1");await stop(canvas);await stop(gw);gateway.close();await sleep(80);db.close();for(const [k,v] of before){if(v===undefined)delete process.env[k];else process.env[k]=v;}fs.rmSync(dir,{force:true,recursive:true});});
    const trace=()=>fs.existsSync(path.join(dir,"trace"))?fs.readFileSync(path.join(dir,"trace"),"utf8").trim().split("\n"):[];
    const wait=async(f:()=>boolean)=>{for(let i=0;i<600;i++){if(f())return;await sleep(20);}assert.fail(JSON.stringify(trace()));};
    const id=dispatcher.start({model:"ch1::tela-h3",prompt:"sole running fixture",seconds:"4",size:"864x480",clientTaskId:"local-managed"}).taskId;
    await wait(()=>trace().includes("POST /v1/videos")&&stores.tasks.events(id).some(x=>x.type==="engine_submitted"));
    const response=await fetch(base+canvasTaskActionPath(id,"cancel"),{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
    assert.equal((await response.json()).task.status,"cancelled");
    await wait(()=>trace().includes("TERM"));
    assert.ok(!trace().includes("EXIT"),"local stop does not wait for native process exit");
    fs.writeFileSync(path.join(dir,"allow-exit"),"1");
    await wait(()=>stores.tasks.events(id).some(e=>e.payload.mechanism==="managed_process_exit"&&e.payload.state==="confirmed"));
    assert.ok(trace().includes("EXIT"));
    assert.deepEqual(trace().filter(x=>x.startsWith("DELETE")),["DELETE /v1/videos/native-running"]);
    assert.equal(trace().filter(x=>x==="POST /v1/videos").length,1);
    assert.equal(stores.tasks.get(id)?.status,"cancelled");
    assert.equal(stores.tasks.get(id)?.result?.media,undefined);
});

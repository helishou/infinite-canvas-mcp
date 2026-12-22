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
    assert.deepEqual(trace.filter(x=>x.startsWith("DELETE ")),["DELETE /v1/videos/native-1"]);
    assert.equal(trace.filter(x=>x==="POST /v1/videos").length,2);
    console.log("two original fixture submissions; "+trace.join(", "));
});
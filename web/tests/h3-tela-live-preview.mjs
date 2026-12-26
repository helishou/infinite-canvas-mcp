/**
 * Real Canvas/Plugin host + SQLite + task routes + synthetic gateway HTTP.
 * No generation request is sent. Preview reads are authenticated and temporary.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

const directory = mkdtempSync(path.join(os.tmpdir(), "h3-tela-preview-"));
process.env.INFINITE_CANVAS_DATA_DIR = directory;
process.env.INFINITE_CANVAS_MEDIA_DIR = path.join(directory, "media");
const require = createRequire(new URL("../../backend/package.json", import.meta.url));
const express = require("express"), sharp = require("sharp");
const { BackendDatabase } = await import("../../backend/src/db.ts");
const { BackendEventBus } = await import("../../backend/src/events.ts");
const { createStores } = await import("../../backend/src/stores/index.ts");
const { registerTaskLifecycleHttpRoutes } = await import("../../backend/src/server/task-lifecycle-http-routes.ts");
const { registerCanvasProjectHttpRoutes } = await import("../../backend/src/server/canvas-project-http-routes.ts");
const { registerLocalModelProxyRoutes } = await import("../../backend/src/server/local-model-proxy.ts");
const { createLogger } = await import("../../backend/src/logger.ts");
const db = new BackendDatabase(path.join(directory, "fixture.sqlite"));
const stores = createStores(db), events = new BackendEventBus();
const png = async background => sharp({ create: { width: 64, height: 36, channels: 3, background } }).png().toBuffer();
const [red,blue,green] = await Promise.all(["red","blue","green"].map(png));
const calls = [];
let phase = "waiting";
const gateway = http.createServer((req,res) => {
    calls.push({ method: req.method, path: req.url, token: req.headers.authorization });
    assert.equal(req.headers.authorization,"Bearer fixture-only");
    if (req.url.startsWith("/v1/models/")) {
        const url = new URL(req.url, "http://127.0.0.1");
        assert.equal(url.pathname, "/v1/models/tela-preset");
        // The Canvas video settings now ask the gateway for the executable
        // workflow plan, not the catalog's default model detail.
        assert.deepEqual([...url.searchParams].sort(), [["reference_count","0"],["video_workflow_plan","1"]]);
        res.setHeader("Content-Type","application/json");
        return res.end(JSON.stringify({ id:"tela-preset", driver:"tela", capability:"video",
            fields:[{id:"preview",input:"preview",name:"生成中预览",type:"dropdown",default:"off",options:["off","on","auto","linear","vae"]}] }));
    }
    if (req.url.startsWith("/api/tasks/")) {
        res.setHeader("Content-Type","application/json");
        return res.end(JSON.stringify({ status:"running", preview: { mime:"image/png", dataUrl:"data:image/png;base64," + blue.toString("base64"), nodeId:"comfy-preview", source:"step", step:5,total:8 } }));
    }
    const remote = req.url.match(/^\/v1\/videos\/([^/]+)(\/preview)?$/);
    if (!remote) { res.statusCode=404; return res.end(); }
    if (remote[2]) {
        if (phase === "waiting" || phase === "off") { res.statusCode=404; return res.end(); }
        return res.writeHead(200, {"Content-Type":"image/png","X-Tela-Preview-Step":phase === "red" ? 2 : 3,"X-Tela-Preview-Steps":10}).end(phase === "red" ? red : green);
    }
    res.setHeader("Content-Type","application/json");
    return res.end(JSON.stringify({ id:remote[1], status:"in_progress", ...(phase==="off"?{}:{preview:{source:"tela",mime:"image/png",url:"/v1/videos/"+remote[1]+"/preview"}}) }));
});
const projectId="overlay-test-main", nodeId="h3-tela", model="fixture::Original", parentPrefix="parent";
const config = { channels:[{id:"fixture",kind:"api",name:"Fixture",baseUrl:"",apiKey:"fixture-only",apiFormat:"openai",models:[{name:"Original",engineModel:"tela-preset",capability:"video"}]}], videoModel:model, channelMode:"local" };
const archivedA="video:archived-a", archivedB="video:archived-b";
const archived = [archivedA,archivedB];
for (const [index,key] of archived.entries()) {
    const file=path.join(directory,index+".webm");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c="+(index?"green":"blue")+":s=64x64:r=8:d=1","-threads","1","-c:v","libvpx",file]);
    stores.media.store(readFileSync(file),{storageKey:key,name:key+".webm",mimeType:"video/webm",category:"output"});
}
const project=()=>db.getCanvasProject(projectId);
const clips=()=>project().nodes[0].metadata.segments;
let api;
try {
    gateway.listen(0,"127.0.0.1"); await once(gateway,"listening");
    const gatewayUrl="http://127.0.0.1:"+gateway.address().port;
    config.channels[0].baseUrl=gatewayUrl;
    stores.settings.set("ai.config",config);
    db.createCanvasProject({id:projectId,title:"Tela preview fixture",revision:0,connections:[],viewport:{x:0,y:0,k:0.5},nodes:[
        {id:nodeId,type:"minimax-h3:video",title:"H3 Fixture",position:{x:100,y:100},width:2500,height:1000,metadata:{segments:[
            {id:"a",start:0,duration:5,prompt:"A",mode:"t2v",selectedVideoModel:model,selectedVideoModelEnabled:true,status:"success",refs:[],referenceBindings:[],results:[],result:"/media/"+encodeURIComponent(archivedA),resultStorageKey:archivedA},
            {id:"b",start:5,duration:5,prompt:"B",mode:"t2v",selectedVideoModel:model,selectedVideoModelEnabled:true,status:"success",refs:[],referenceBindings:[],results:[],result:"/media/"+encodeURIComponent(archivedB),resultStorageKey:archivedB},
        ]}},
    ]});
    const app=express();app.use(express.json());
    registerTaskLifecycleHttpRoutes(app,{db,stores,events,deps:{}});
    registerCanvasProjectHttpRoutes(app,{db,stores,events,getSelectionRealtime:()=>undefined,logger:createLogger("fixture")});
    registerLocalModelProxyRoutes(app);
    api=app.listen(0,"127.0.0.1");await once(api,"listening");
    const base="http://127.0.0.1:"+api.address().port;
    const setClip=(id,patch)=>db.applyCanvasProjectOperations(projectId,undefined,[{type:"update_h3_segment",nodeId,segmentId:id,patch}],{runtimeWrite:true,source:{kind:"system"}});
    const loaded=new Set(), modelCallStart=new Map();
    await checkCanvasSurface(project(),async ({page,canvas,theme,reopen})=>{
        page.setDefaultTimeout(20000);
        const suffix=theme, parent=parentPrefix+"-"+suffix, a="a-"+suffix,b="b-"+suffix;
        const focus=async()=> {
            await canvas.locator('[data-canvas-zoom-controls]').getByRole("button",{name:/总览全部节点|Fit all nodes/}).click();
            await canvas.locator('[data-node-id="'+nodeId+'"]').first().click({position:{x:35,y:15}});
        };
        const stage=canvas.locator(".minimax-player-stage").first();
        const active=id=>stage.locator("xpath=self::*[@data-h3-live-preview='"+id+"']");
        const select=async id=>{
            const target=canvas.locator('[title^="Clip "][data-segment-id="'+id+'"]').first();
            await target.click();
        };
        await focus();
        // This is the actual field schema from gateway detail, not synthetic UI props.
        const previewField=canvas.locator('[data-control="生成中预览"]').first();
        await previewField.waitFor();
        assert.ok(calls.slice(modelCallStart.get(theme)).some(call => {
            const url = new URL(call.path, "http://127.0.0.1");
            return call.method === "GET" && url.pathname === "/v1/models/tela-preset"
                && url.searchParams.get("video_workflow_plan") === "1"
                && url.searchParams.get("reference_count") === "0";
        }), "the selected video model must request its actual workflow plan");
        assert.match(await previewField.textContent(),/off/);
        await previewField.locator(".ant-select").click();
        await page.getByText("auto",{exact:true}).last().click();
        for (let i=0;i<100 && clips()[0].selectedVideoModelFieldValues?.[model+"::tela-preset"]?.preview!=="auto";i++) await new Promise(resolve=>setTimeout(resolve,100));
        assert.equal(clips()[0].selectedVideoModelFieldValues[model+"::tela-preset"].preview,"auto");
        assert.equal(clips()[1].selectedVideoModelFieldValues?.[model+"::tela-preset"]?.preview,undefined);
        // Persist a frozen original receipt and an intentionally stale sibling
        // sharing the parent. The UI cannot display that sibling's preview.
        stores.tasks.create(parent,"canvas-h3-run",{projectId},{});
        stores.tasks.update(parent,{status:"running",result:{currentChildTaskId:a}});
        for (const [id,segmentId,driver] of [[a,"a","tela"],[b,"b","comfyui"]]) {
            stores.tasks.create(id,"canvas-video",{model},{parentTaskId:parent,canvasBinding:{projectId,nodeId,segmentId}});
            stores.tasks.update(id,{status:"running"});
            stores.tasks.addEvent(id,"engine_submitted",{engineTaskId:"remote-"+id,baseUrl:gatewayUrl,model,driver});
            setClip(segmentId,{parentTaskId:parent,runtimeTaskId:id,status:"loading"});
        }
        phase="waiting";
        await reopen();await focus();
        await page.waitForResponse(res=>new URL(res.url()).pathname==="/tasks/"+parent);
        assert.equal(await stage.getAttribute("data-h3-live-preview"),null);
        phase="red";
        await active(a).waitFor();
        assert.equal(await stage.locator("img").getAttribute("src"),"data:image/png;base64,"+red.toString("base64"));
        assert.match(await stage.textContent(),/实时预览 2\/10/);
        assert.equal(await stage.locator(".minimax-player-image").getAttribute("draggable"),"false");
        phase="green";
        await page.waitForFunction(src=>document.querySelector(".minimax-player-stage img")?.getAttribute("src")===src,"data:image/png;base64,"+green.toString("base64"));
        await select("b");
        assert.equal(await stage.getAttribute("data-h3-live-preview"),null,"another Clip cannot inherit current parent's preview");
        await page.waitForResponse(res=>new URL(res.url()).pathname==="/tasks/"+parent);
        assert.equal(await stage.getAttribute("data-h3-live-preview"),null);
        stores.tasks.update(parent,{status:"running",result:{currentChildTaskId:b}});
        stores.tasks.update(a,{status:"succeeded"});
        await active(b).waitFor();
        assert.equal(await stage.locator("img").getAttribute("src"),"data:image/png;base64,"+blue.toString("base64"));
        assert.match(await stage.textContent(),/实时预览 5\/8/);
        stores.tasks.update(b,{status:"succeeded"});
        stores.tasks.update(parent,{status:"succeeded"});
        await stage.locator("xpath=self::*[not(@data-h3-live-preview)]").waitFor();
        assert.equal(await stage.getAttribute("data-h3-live-preview"),null);
        await page.waitForFunction(() => {
            const video = [...document.querySelectorAll(".minimax-player-stage video")].find(v => v.controls);
            return video?.readyState >= 1 && video.currentSrc.includes("archived-b");
        });
        assert.ok(calls.every(call=>call.method==="GET"),"the entire UI only reads from the gateway");
        assert.equal(clips()[1].resultStorageKey,archivedB);
        assert.equal(clips()[0].resultStorageKey,archivedA);
        console.log("PASS",theme,"real settings alias and persistence, first-frame wait, evolving Tela preview, exact Clip isolation, ordinary Comfy preview, archived result restored");
    },{browserHistory:true,productionBackend:true,viewport:{width:1900,height:1100},routeBackend:async(route,_,theme)=>{
        if (!loaded.has(theme)) {
            loaded.add(theme);modelCallStart.set(theme,calls.length);phase="waiting";
            for (const id of ["a","b"]) setClip(id,{status:"success",parentTaskId:"",runtimeTaskId:"",selectedVideoModelFieldValues:{}});
        }
        const req=route.request(),url=new URL(req.url()),p=url.pathname;
        const done=async(json,status=200)=>{await route.fulfill({json,status});return true;};
        if(p==="/settings/ai-config")return done({ok:true,config});
        if(p==="/canvas/projects/"+projectId)return done({ok:true,project:project()});
        if(p==="/canvas/projects")return done({ok:true,projects:[project()]});
        if(p.endsWith("/production-context"))return done({ok:true,context:{role:"ordinary",canvasId:projectId}});
        if(p.endsWith("/changes"))return done({ok:true,...db.readCanvasChanges(projectId,Number(url.searchParams.get("afterRevision")))});
        if(p.startsWith("/media/")) {
            const key=decodeURIComponent(p.split("/")[2]);
            const stored=stores.media.meta(key);
            if(stored){
                const body=await stores.media.read(key);
                const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||"");
                if(range){
                    const from=Number(range[1]),to=Math.min(Number(range[2]||body.length-1),body.length-1);
                    await route.fulfill({status:206,contentType:stored.mimeType,body:body.subarray(from,to+1),headers:{"content-range":`bytes ${from}-${to}/${body.length}`,"accept-ranges":"bytes"}});
                }else await route.fulfill({contentType:stored.mimeType,body});
                return true;
            }
        }
        if(/^\/tasks\/[^/]+$/.test(p)||p==="/api/local-model-detail"||/^\/canvas\/projects\/[^/]+\/(?:ops|text|storyboard-track)$/.test(p)) {
            const res=await fetch(base+p+url.search,{method:req.method(),...(req.method()==="GET"?{}:{headers:{"Content-Type":"application/json"},body:req.postData()})});
            return done(await res.json(),res.status);
        }
        return false;
    }});
} finally {
    api?.closeAllConnections(); api?.close();
    gateway.closeAllConnections(); gateway.close();
    db.close();rmSync(directory,{recursive:true,force:true});
}

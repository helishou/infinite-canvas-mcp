import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createServer, preview } from "vite";
import { createRequire } from "node:module";

const dir=mkdtempSync(path.join(os.tmpdir(),"studio-live-video-"));
process.env.INFINITE_CANVAS_DATA_DIR=dir;
process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(dir,"media");
const require=createRequire(new URL("../../backend/package.json",import.meta.url));
const express=require("express");
const {BackendDatabase}=await import("../../backend/src/db.ts");
const {createStores}=await import("../../backend/src/stores/index.ts");
const {registerTaskLifecycleHttpRoutes}=await import("../../backend/src/server/task-lifecycle-http-routes.ts");
const {BackendEventBus}=await import("../../backend/src/events.ts");
const {EpisodeProductionService}=await import("../../backend/src/drama/production.ts");
const {PipelineStore}=await import("../../backend/src/drama/pipeline-store.ts");
const {DramaPipeline}=await import("../../backend/src/drama/pipeline.ts");
const {registerDramaPipelineRoutes}=await import("../../backend/src/server/drama-pipeline-routes.ts");
const {registerDramaProductionRoutes,studioSegmentQueueReader}=await import("../../backend/src/server/drama-production-routes.ts");
const {emptyEpisodeProduction}=await import("@basketikun/canvas-agent/drama/production-contract");
const db=new BackendDatabase(path.join(dir,"fixture.sqlite")),stores=createStores(db),store=new PipelineStore(path.join(dir,"fixture.sqlite"));
const now=new Date().toISOString(), token="fixture";
const service=new EpisodeProductionService(db,undefined,dir);
const pipeline=new DramaPipeline({store,token,segmentQueueReader:studioSegmentQueueReader(service)});
const app=express();app.use(express.json());
registerDramaProductionRoutes(app,service);
registerDramaPipelineRoutes(app,pipeline,db);
registerTaskLifecycleHttpRoutes(app,{db,stores,events:new BackendEventBus(),deps:{cancelTask:async task=>{
    assert.equal(task.id,"live");
    db.updateTask(task.id,{status:"cancelled"});
    patch(clip,{runtimeTaskId:"",status:"cancelled"});
    return db.getTask(task.id);
}}});
const file=path.join(dir,"old.mp4");
execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c=blue:s=64x64:r=8:d=1","-threads","1","-c:v","libx264","-pix_fmt","yuv420p",file]);
const old=stores.media.store(readFileSync(file),{name:"old.mp4",mimeType:"video/mp4",category:"output"});
const root="demo", episode="A", canvas="canvasA", node="h3", target="seg", clip="physical";
db.upsertCanvasFolder({id:root,name:"Studio fixture",isDrama:true,createdAt:now});
const episodes=[["A","canvasA"],["B","canvasB"]].map(([id,canvasId],i)=>({id,canvasId,dramaId:root,episodeNumber:4+i,title:"测试集 "+id,synopsis:"fixture"}));
for(const ep of episodes){
    db.createCanvasProject({id:ep.canvasId,title:ep.title,connections:[],nodes:[{id:node,type:"minimax-h3",metadata:{productionOwnerKind:"episode",productionOwnerId:ep.id,segments:[
        {id:clip,prompt:"Saved prompt",productionClipProjection:{targetId:target},status:"success",duration:3,inputOutdated:true,resultStorageKey:old.storageKey},
        {id:"next",prompt:"Next prompt",productionClipProjection:{targetId:"seg-next"},status:"idle",duration:3}
    ]}}]});
    db.upsertDramaEpisode(ep);
    const draft=emptyEpisodeProduction();
    draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},sourceHash:"f".repeat(64),modules:{},boundaries:[],shotInputs:{},executionAuthorized:false,unresolved:[],workflow:{},assets:{},artifacts:[],
        source:{version:2,prompt_assembly:{version:2},ledger:{contract_version:2},fps_num:24,fps_den:1,shots:[
            {id:"shot",duration_frames:72,visual:"Scene"}, {id:"next-shot",duration_frames:72,visual:"Next"}
        ],segments:[{id:target,shot_ids:["shot"],mode:"T2VA"},{id:"seg-next",shot_ids:["next-shot"],mode:"T2VA"}]}};
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,updated_at) VALUES (?,1,?,?)").run(ep.id,JSON.stringify(draft),now);
}
store.upsert({dramaId:root,status:"paused"});
const api=app.listen(0,"127.0.0.1");await once(api,"listening");
const base="http://127.0.0.1:"+api.address().port;
const read=async route=>{const res=await fetch(base+route);assert.ok(res.ok,route);return res.json()};
const frozen=await read("/drama/episodes/A/production");
assert.equal(frozen.production.draft.director.source.segments[0].state.videoStatus,"stale");
const patch=(id,patch)=>db.applyCanvasProjectOperations(canvas,undefined,[{type:"update_h3_segment",nodeId:node,segmentId:id,patch}],{runtimeWrite:true});
const updates=[];
const stateRow=(id,status,params={})=>{
    db.createTask(id,"canvas-video",{projectId:canvas,nodeId:node,segmentId:clip},params);
    db.updateTask(id,{status});
};
stateRow("live","running");
patch(clip,{runtimeTaskId:"live",status:"loading"});
// More recently touched history and a foreign node cannot replace the attachment.
stateRow("detached","running");
db.createTask("foreign","canvas-video",{projectId:"canvasB",nodeId:node,segmentId:clip},{});
db.updateTask("foreign",{status:"running"});
assert.equal((await read("/drama/episodes/A/production")).production.draft.director.source.segments[0].state.videoStatus,"running");
let freezeProduction=true;
const webRoot=path.resolve(import.meta.dirname,"..");
const production=process.argv.includes("--production");
// CI already builds Web. Serve those actual production assets so a previous
// canvas fixture's Vite dependency cache cannot trigger a mid-navigation reload.
// Standalone development runs also use an isolated per-test optimization cache.
const server=await (production
    ? preview({root:webRoot,preview:{host:"127.0.0.1",port:0}})
    : createServer({root:webRoot,cacheDir:path.join(dir,"vite"),server:{host:"127.0.0.1",port:0,hmr:false,watch:null},
        optimizeDeps:{entries:["index.html"],include:["dayjs","zustand/react/shallow","antd/es/locale/en_US","antd/es/locale/zh_CN","dayjs/locale/zh-cn","@codemirror/lang-javascript","@uiw/react-codemirror"]}}));
let browser,page;
const errors=[],requests=[];
try{
    if(!production) await server.listen();
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const origin="http://127.0.0.1:"+server.httpServer.address().port;
    page=await browser.newPage({viewport:{width:1800,height:1000}});
    page.setDefaultTimeout(30000);
    page.on("pageerror",e=>errors.push(e.message));
    await page.addInitScript(()=>sessionStorage.setItem("backend-connection",JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"})));
    await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
    await page.route("**/*",async route=>{
        const req=route.request(),url=new URL(req.url()),p=url.pathname;
        if(url.origin===origin&&req.method()==="GET"&&!/^\/(media|events|agent|api)\b/.test(p))return route.continue();
        requests.push(req.method()+" "+p+url.search);
        if(p==="/drama/episodes/A/production"&&freezeProduction)return route.fulfill({json:frozen});
        if(/^\/drama\/episodes\/[^/]+\/production$/.test(p)||p==="/tasks"||p.startsWith("/tasks/")||p.startsWith("/drama/"+root+"/pipeline/status")||p.endsWith("/pipeline/cancel-job")){
            // Real authoritative HTTP routes, not response shims.
            const res=await fetch(base+p+url.search,{method:req.method(),...(req.method()==="GET"?{}:{headers:{"Content-Type":"application/json"},body:req.postData()})});
            if(req.method()!=="GET")updates.push(p.startsWith("/tasks/")?{path:p}:{path:p,body:req.postDataJSON()});
            return route.fulfill({status:res.status,json:await res.json()});
        }
        const ep=episodes.find(ep=>p==="/drama/episodes/"+ep.id);
        const json={ok:true,folders:[{id:root,name:"Studio fixture",isDrama:true}],episodes:[],assets:[],projects:[],logs:[],tasks:[],runs:[],lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
        if(p==="/drama/projects/demo/episodes")json.episodes=episodes;
        if(p==="/config")json.token=token;
        if(ep)Object.assign(json,{episode:ep,canvas:db.getCanvasProject(ep.canvasId)});
        if(p.startsWith("/canvas/projects/")&&p.endsWith("/production-context"))json.context={role:"episode",owner:{kind:"episode",id:episode},episodeId:episode,dramaId:root,canvasId:canvas};
        if(p.startsWith("/media/"))return route.fulfill({status:200,body:readFileSync(file),contentType:"video/mp4"});
        return route.fulfill({json});
    });
    const goto=id=>page.goto(origin+"/drama-studio?dramaId=demo&episodeId="+id+"&workspace=shots");
    const card=page.locator('[data-segment="seg"]');
    const cover=card.locator("[data-studio-segment-cover]");
    const button=card.locator("[data-studio-segment-generate]");
    const check=async (status,busy)=>{
        await page.waitForFunction(({status})=>document.querySelector('[data-segment="seg"] [data-studio-segment-cover]')?.getAttribute("data-studio-video-status")===status,{status});
        assert.equal(await button.getAttribute("data-studio-segment-cancel"),busy?"1":null);
        assert.equal(await cover.getAttribute("data-studio-video"),"1","previous archive retained");
    };
    await goto("A"); await check("running",true);
    await page.locator("[data-studio-queue-toggle]").click();
    await page.locator('[data-studio-queue-row="canvas:live"],[data-studio-queue-row="seg:A:seg:video"]').first().waitFor();
    assert.match(await page.locator("[data-studio-queue-list]").innerText(),/生成中/);
    assert.equal(await page.locator('[data-studio-queue-row="canvas:detached"]').count(),0);
    assert.equal(await card.locator("[data-studio-segment-state]").getAttribute("data-studio-segment-state"),"busy");
    await button.click();
    await page.getByRole("dialog").getByRole("button",{name:"停止生成",exact:true}).click();
    await page.getByRole("dialog").waitFor({state:"hidden"});
    freezeProduction=false;
    assert.equal(db.getTask("live").status,"cancelled");
    await check("cancelled",false);
    assert.deepEqual(updates,[{path:"/tasks/live/cancel"}]);
    await page.waitForFunction(()=>!document.querySelector('[data-studio-queue-row="canvas:live"]'));
    assert.equal(db.getTask("detached").status,"running");
    // Scheduler awaiting dispatch: card and queue use the same exact job, no child.
    store.enqueue({id:"job-next",dramaId:root,episodeId:episode,kind:"segment_video",stage:"segment_video",dedupeKey:"job-next",
        payload:{episodeId:episode,segmentId:target,canvasSegmentId:clip,segmentIndex:0,episodeNumber:4}});
    await goto("A");await check("queued",true);
    await page.locator("[data-studio-queue-toggle]").click();
    await page.locator('[data-studio-queue-row="seg:A:seg:video"]').waitFor();
    await button.click();
    await page.getByRole("dialog").getByRole("button",{name:"停止生成",exact:true}).click();
    await page.getByRole("dialog").waitFor({state:"hidden"});
    assert.equal(store.job("job-next").status,"canceled");
    await check("cancelled",false);
    await goto("B");await check("stale",false);
    await goto("A");await check("cancelled",false);
    patch(clip,{runtimeTaskId:"",parentTaskId:"",status:"success",inputOutdated:false});
    await goto("A");await check("unverified",false);
    assert.equal(await card.locator("[data-studio-segment-state]").getAttribute("data-studio-segment-state"),"review");
    assert.deepEqual(errors,[]);
    assert.equal(updates.filter(x=>x.path.endsWith("/cancel-job")).length,1);
    assert.equal(updates.filter(x=>/generate/.test(x.path)).length,0);
    console.log("PASS real Studio route + SQLite/HTTP: stale production snapshot vs live task, retained video, detached/foreign exclusion, one exact cancel, waiting job cancel, cross-episode reload");
}catch(error){
    console.error("BROWSER FAILURE",String(error),{
        mode:production?"production":"development", url:page?.url(), errors, requests:requests.slice(-25),
        cards:await page?.locator("[data-studio-segment-cover]").evaluateAll(covers=>covers.map(cover=>({
            segment:cover.closest("[data-segment]")?.getAttribute("data-segment"), status:cover.getAttribute("data-studio-video-status"),
        }))).catch(()=>[]),
    });
    throw error;
}finally{
    await browser?.close();
    if(production) await new Promise(resolve=>server.httpServer.close(resolve));
    else await server.close();
    pipeline.stop();api.closeAllConnections();api.close();store.close();db.close();rmSync(dir,{force:true,recursive:true});
}

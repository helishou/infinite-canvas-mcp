import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { chromium } from "playwright";
import { createServer, preview } from "vite";

const cacheDir=await mkdtemp(path.join(os.tmpdir(),"studio-review-"));
const productionDist=process.env.STUDIO_PRODUCTION_DIST;
const server=await (productionDist ? preview({root:path.resolve(import.meta.dirname,".."),build:{outDir:productionDist},preview:{port:0,host:"127.0.0.1"}})
    : createServer({root:path.resolve(import.meta.dirname,".."),cacheDir,server:{port:0,host:"127.0.0.1",hmr:false},optimizeDeps:{include:["dayjs","zustand/react/shallow"],entries:["tests/studio-refresh.html"]}}));
const ep={id:"ep5",canvasId:"canvas5",dramaId:"demo",episodeNumber:5,title:"第五集",fullPlot:"剧本正文"};
const shots=Array.from({length:15},(_,i)=>({id:"shot"+i,visual:"画面"+i,duration_frames:144}));
const segments=shots.map((shot,i)=>({id:"s"+i,title:"段 "+(i+1),shot_ids:[shot.id]}));
const source={version:2,prompt_assembly:{version:2},ledger:{contract_version:2},fps_num:24,fps_den:1,shots,segments};
let browser;
try {
    if(!productionDist) await server.listen();
    const origin="http://127.0.0.1:"+server.httpServer.address().port;
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const errors=[], writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.addInitScript(()=>sessionStorage.setItem("backend-connection",JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"})));
    await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
    let ready=8, approved=false, rejected=false, fingerprint="a".repeat(64);
    const project=()=>({id:ep.canvasId,revision:1,nodes:[{id:"h3",type:"minimax-h3:video",metadata:{segments:segments.map((s,i)=>({id:"clip"+i,productionClipProjection:{targetId:s.id},prompt:i<ready?"镜头 "+i:"",duration:6,referenceBindings:[]}))}}],connections:[]});
    const summary=()=>({total:15,counts:{ready,writing:15-ready,queued:0,failed:0},contentFingerprint:fingerprint,segments:segments.map((s,i)=>({segmentId:s.id,number:i+1,promptState:i<ready?"ready":"writing",issues:[]})),review:{required:true,state:approved?"approved":ready===15?"pending":"not_ready",action:ready===15&&!approved?"approve_content":"none",blockingSegmentIds:segments.slice(ready).map(s=>s.id),expectedFingerprint:fingerprint}});
    await page.route("**/*",async route=>{
        const req=route.request(),url=new URL(req.url()),p=url.pathname;
        if(url.origin===origin && req.method()==="GET"&&!/^\/(api|agent|media|events|camera-library)\b/.test(p))return route.continue();
        const json={ok:true,folders:[{id:"demo",name:"测试短剧",isDrama:true}],assets:[],episodes:[],tasks:[],projects:[],logs:[],versions:[],lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
        if(p==="/drama/projects/demo/episodes") json.episodes=[ep];
        if(p==="/drama/episodes/ep5/production") json.production={episodeId:ep.id,revision:1,draft:{director:{source:{...source,segments:segments.map((s,i)=>({...s,state:{promptStatus:i<ready?"ready":"running"}}))}}}};
        if(p==="/drama/episodes/ep5")Object.assign(json,{episode:ep,canvas:project()});
        if(p==="/canvas/projects/canvas5")json.project=project();
        if(p==="/drama/demo/pipeline/status")Object.assign(json,{pipeline:{status:"running",review_mode:"every",media_mode:"auto"},pipelineState:"running",jobs:[{id:"p",episodeId:ep.id,stage:"prompts",status:"succeeded"},{id:"v",episodeId:ep.id,stage:"video",status:"queued"}],episodeReadiness:{ep5:summary()},jobCounts:{running:0,queued:1,succeeded:1,failed:0}});
        if(req.method()==="POST"&&!p.startsWith("/canvas/draft-sessions/")){
            writes.push({path:p,body:req.postDataJSON()});
            if(p.endsWith("/pipeline/approve")){
                if(!rejected){rejected=true;fingerprint="b".repeat(64);return route.fulfill({status:409,json:{ok:false,error:"审阅内容已变化"}})}
                assert.equal(req.postDataJSON().expectedFingerprint,fingerprint);approved=true;
            }
        }
        return route.fulfill({json});
    });
    const url=origin+(productionDist?"/drama-studio":"/tests/studio-refresh.html")+"?dramaId=demo&episodeId=ep5";
    await page.goto(url);
    await page.locator('[data-studio-banner="prompt-progress"]').waitFor({timeout:90000});
    assert.match(await page.locator('[data-studio-banner="prompt-progress"]').innerText(),/8\/15/);
    assert.equal(await page.getByRole("button",{name:"确认，生成视频",exact:true}).count(),0);
    ready=15;
    // Existing Studio polling must detect the last writer finishing without a reload.
    const approve=page.getByRole("button",{name:"确认，生成视频",exact:true});
    await approve.waitFor({timeout:90000});
    await approve.click();
    await page.getByText(/确认失败：.*审阅内容已变化/).first().waitFor();
    await approve.click();
    await approve.waitFor({state:"hidden",timeout:15000});
    assert.equal(writes.filter(w=>w.path.endsWith("/pipeline/approve")).length,2);
    assert.equal(writes.filter(w=>w.path.endsWith("/production/ops")||w.path.endsWith("/pipeline/resume")).length,0);
    assert.deepEqual(errors,[]);
    console.log("Studio episode review: 8/15 -> 15/15; conflict refresh; exact prior version, single API, no generation");
} finally {
    await browser?.close();
    if(productionDist)await new Promise(resolve=>server.httpServer.close(resolve));else await server.close();
    await rm(cacheDir,{recursive:true,force:true});
}

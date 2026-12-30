import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const root=path.resolve(import.meta.dirname,"..");
const requireWeb=createRequire(path.join(root,"web/package.json"));
const {createServer}=await import(pathToFileURL(requireWeb.resolve("vite")).href);
const directory=await fs.mkdtemp(path.join(os.tmpdir(),"studio-quality-review-"));
const fixture=path.join(root,"web","quality-review-fixture-"+path.basename(directory));
process.env.CANVAS_TEST_VITE_CACHE=path.join(directory,"vite");
let vite,browser;
try{
    await fs.mkdir(fixture);
    // Real decodable media, generated from a synthetic color source. No inference or production assets.
    const mp4=path.join(directory,"fixture.mp4");
    execFileSync(process.env.FFMPEG_PATH||"ffmpeg",["-hide_banner","-loglevel","error","-f","lavfi","-i","color=c=blue:s=320x180:r=24","-t","6","-c:v","libx264","-pix_fmt","yuv420p","-movflags","+faststart",mp4]);
    const contents=await fs.readFile(mp4),sha=createHash("sha256").update(contents).digest("hex");
    await fs.writeFile(path.join(fixture,"index.html"),'<html><body><div id="root" style="height:100vh"></div><script type="module" src="./main.tsx"></script></body></html>');
    await fs.writeFile(path.join(fixture,"main.tsx"),`
        import React,{useState} from "react"; import {createRoot} from "react-dom/client";
        import {App,ConfigProvider} from "antd"; import {createInstance} from "i18next"; import {I18nextProvider} from "react-i18next";
        import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
        import zhCN from "@/i18n/locales/zh-CN";import {StudioDetailPanel} from "@/pages/drama-studio/studio-detail-panel";
        import "@/index.css";
        const i=createInstance(); await i.init({lng:"zh-CN",resources:{"zh-CN":{translation:zhCN}},initAsync:false});
        const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
        const ep={id:"ep",no:1,title:"验收",canvasId:"canvas",stage:"complete",doneStages:[],jobs:{failed:0,succeeded:0,running:0}};
        const segments=[{id:"s1",shot_ids:["shot1"]},{id:"s2",shot_ids:["shot2"]},{id:"s3",shot_ids:["shot3"]}];
        const source={segments,shots:segments.map((seg,i)=>({id:seg.shot_ids[0],segment_id:seg.id,scene_id:"scene",story_order:i,duration_frames:96,visual:"fixture"})),project:{fps:24}};
        const production={episodeId:"ep",revision:4,draft:{director:{source,sourceHash:"hash",clipGroups:[],workflow:{finalResource:{storageKey:"video:final",at:"2026-12-30T00:00:00Z",stale:false}},boundaries:[]}},published:null,publishedVersion:0,updatedAt:"2026-12-30"};
        const media=(targetId,key,gen)=>({id:"clip-"+targetId,targetId,nodeId:"node-"+targetId,title:targetId,storageKey:key,selectedStorageKey:key,duration:4,videoDurationSec:6,inputOutdated:false,status:"succeeded",outputState:"current",generationLogId:gen});
        function Fixture(){
            const [changed,setChanged]=useState(false);
            const clips=[media("s1","video:one","g1"),media("s2",changed?"video:replacement":"video:two",changed?"g3":"g2")];
            return <div style={{display:"flex", flexDirection:"column",height:"100vh"}}><button id="switch" onClick={()=>setChanged(true)}>Change selection</button><StudioDetailPanel
                tab="clips" episode={ep as any} production={production as any} clipMedia={clips as any} dramaId="drama"
                onRescript={()=>{}} onCompose={()=>{}} onExportJianying={()=>{}} onOpenCanvas={()=>{}} onSwitchToScript={()=>{}}
                onLocateSegment={target=>document.body.dataset.located=target}/></div>;
        }
        createRoot(document.getElementById("root")!).render(<I18nextProvider i18n={i}><QueryClientProvider client={client}><ConfigProvider><App><Fixture/></App></ConfigProvider></QueryClientProvider></I18nextProvider>);
    `);
    vite=await createServer({configFile:path.join(root,"web/vite.config.ts"),root:path.join(root,"web"),server:{host:"127.0.0.1",port:0,hmr:false}});
    await vite.listen();
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const page=await browser.newPage({viewport:{width:1440,height:980}}),errors=[],requests=[];
    let marked=false;
    page.on("pageerror",e=>{errors.push(e.message);console.error("PAGE",e.message);});
    const base="http://127.0.0.1:"+vite.httpServer.address().port;
    await page.addInitScript(base=>sessionStorage.setItem("backend-connection",JSON.stringify({url:base,token:"fixture"})),base);
    const clip=(targetId,storageKey,generationLogId,clipNumber,visualReview,level)=>({targetId,clipNumber,shotIds:[],duration:4,promptSha256:null,inputFingerprint:null,technicalStatus:"no_static_findings",semanticReview:"not_reviewed",references:[],issues:[],visualReview,reviewBasis:"basis"+clipNumber,reviewScope:{level,verifiedHistoricalReferences:1,verifiedCurrentReferences:level==="media_only"?0:1,historicalInputs:"recorded"},selectedVideo:{storageKey,generationLogId,sha256:sha,state:"selected",durationMs:6000,sampleTimesMs:[250,3000],submitted:null}});
    await page.route(url=>url.pathname.startsWith("/drama/episodes/"),async route=>{
        const req=route.request(),url=new URL(req.url());
        requests.push({method:req.method(),path:url.pathname});
        if(url.pathname.endsWith("/dialogue-audit/review")){
            assert.equal(req.method(),"POST");
            assert.deepEqual(Object.keys(req.postDataJSON()).sort(),["decision","issueId","operationId","reviewBasis","taskId"]);
            const receipt=req.postDataJSON();
            assert.match(url.pathname,/clips\/s2\//);
            assert.equal(receipt.taskId,"audit-task");
            assert.equal(receipt.reviewBasis,sha);
            assert.equal(receipt.issueId,"issue-1");
            assert.equal(receipt.decision,"false_positive");
            marked=true;return route.fulfill({json:{ok:true}});
        }
        if(url.pathname.endsWith("director-prompt-audit"))return route.fulfill({json:{ok:true,episodeId:"ep",sourceHash:"hash",productionRevision:4,canvasRevision:4,mediaSubmitted:false,semanticVerified:false,clips:[clip("s1","video:one","g1",1,"consistent","media_only"),clip("s2","video:two","g2",2,"not_reviewed","current_references")],continuity:[{leftTargetId:"s1",rightTargetId:"s2",leftClipNumber:1,rightClipNumber:2,status:"not_checked",legacyReview:"usable",left:{storageKey:"video:one",sha256:sha,sampleTimesMs:[5000]},right:{storageKey:"video:two",sha256:sha,sampleTimesMs:[100]}}]}});
        if(url.pathname.endsWith("segment-submission-receipt"))return route.fulfill({json:{ok:true,basis:"recorded_submission",targetId:"s1",storageKey:"video:one",generationLogId:"g1",sha256:sha,currentPrompt:"当前正文 fixture",authoredPrompt:"历史正文 fixture",referenceInputs:[]}});
        if(url.pathname.endsWith("final-dialogue-audit"))return route.fulfill({json:{ok:true,sourceHash:"hash",revision:4,state:"unavailable",message:"fixture",technical:{state:"verified",width:320,height:180,durationMs:6000},segments:[{targetId:"__final__",storageKey:"video:final",plan:[]}]}});
        if(url.pathname.endsWith("dialogue-audit"))return route.fulfill({json:{ok:true,sourceHash:"hash",revision:4,state:"ready",taskId:"audit-task",message:"fixture",segments:[{targetId:"s2",storageKey:"video:two",generationLogId:"g2",verifiedSha256:sha,reviewBasis:sha,plan:[],report:{status:"review",note:"",lines:[],assessment:{state:"asr_review",source:"asr",humanListening:marked},issues:[{id:"issue-1",kind:"action_readout",certainty:"suspected",start:2.25,end:3.5,text:"动作说明",message:"候选疑点",...(marked?{reviewed:{decision:"false_positive",reviewedAt:"2026-12-30T10:00:00Z"}}:{})}]}}]}});
        return route.fulfill({status:404,body:"fixture"});
    });
    await page.route(url=>url.pathname.startsWith("/media/"),async route=>{
        const url=new URL(route.request().url());
        if(url.searchParams.has("reviewSha256"))assert.equal(url.searchParams.get("reviewSha256"),sha);
        return route.fulfill({status:200,body:contents,contentType:"video/mp4",headers:{"accept-ranges":"bytes"}});
    });
    await page.goto(base+"/"+path.basename(fixture)+"/index.html");
    const review=page.locator("[data-studio-quality-review]");
    await review.waitFor({timeout:90000});
    assert.equal(requests.length,0,"opening the final tab must not run quality review");
    await review.getByRole("button",{name:"加载质量证据"}).click();
    const one=review.locator('[data-studio-quality-segment="s1"]'),two=review.locator('[data-studio-quality-segment="s2"]');
    await two.locator("[data-studio-quality-issue]").waitFor();
    assert.equal(await one.locator("[data-studio-quality-visual]").getAttribute("data-studio-quality-visual"),"insufficient");
    assert.equal(await two.locator("[data-studio-quality-audio]").getAttribute("data-studio-quality-audio"),"review");
    assert.equal(await review.locator('[data-studio-quality-segment="s3"] [data-studio-quality-archive]').getAttribute("data-studio-quality-archive"),"missing");
    assert.equal(requests.filter(r=>r.method!=="GET").length,0);
    await two.locator("[data-studio-quality-issue]").getByRole("button",{name:"定位到实际时间点"}).click();
    const player=page.locator('video[data-studio-video="clip"]');
    await player.waitFor();
    await page.waitForFunction(()=>{const el=document.querySelector('video[data-studio-video="clip"]');return el&&Math.abs(el.currentTime-2.25)<0.02;});
    assert.match(await player.getAttribute("src"),/reviewSha256=/);
    assert.equal(await player.evaluate(el=>el.paused),true);
    await two.getByRole("button",{name:"识别误报",exact:true}).click();
    await page.getByRole("button",{name:"人工回听标记",exact:true}).click();
    await two.getByText("人工回听标记: 识别误报",{exact:true}).waitFor();
    assert.equal(requests.filter(r=>r.method==="POST").length,1,"only human review receipt is posted");

    await one.getByRole("button",{name:"抽样对照 / 定向返修"}).click();
    await one.getByRole("button",{name:"对照当前正文 / 原任务正文"}).click();
    await page.getByText("当前正文 fixture",{exact:true}).waitFor();
    await page.getByText("历史正文 fixture",{exact:true}).waitFor();
    await page.locator(".ant-modal-close").last().click();
    await review.locator("summary").filter({hasText:"相邻切点"}).click();
    await review.getByText(/旧切点判断，仅作历史记录/).waitFor();
    await page.locator("#switch").click();
    await page.waitForFunction(()=>!document.querySelector('[data-studio-quality-segment="s2"] [data-studio-quality-issue]'));
    assert.equal(await two.getByRole("button",{name:"定位到实际时间点"}).count(),0);
    assert.equal(requests.filter(r=>r.method!=="GET").length,1);
    assert.deepEqual(errors,[]);
    console.log("PASS: actual Studio final entry, evidence-only GET, media-only / missing distinction, real segment seek, prompt comparison and stale selection rejection");
}finally{
    await browser?.close();await vite?.close();await fs.rm(fixture,{recursive:true,force:true});await fs.rm(directory,{recursive:true,force:true});
}

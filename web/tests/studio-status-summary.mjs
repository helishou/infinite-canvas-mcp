import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Exercise the actual Studio page. Intercept business traffic: this test never starts an engine.
const cacheDir = process.env.STUDIO_VITE_CACHE || await mkdtemp(path.join(os.tmpdir(), "studio-status-summary-"));
const vite = await createServer({root:path.resolve(import.meta.dirname,".."),cacheDir,server:{host:"127.0.0.1",port:0,hmr:false},
    optimizeDeps:{entries:["tests/studio-refresh.html"],include:["dayjs","zustand/react/shallow"]}});
let browser;
try {
    await vite.listen();
    const origin="http://127.0.0.1:"+vite.httpServer.address().port;
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:process.env.CHROMIUM_TEST_ARGS?.split(" ").filter(Boolean)});
    const cases=[[1440,900,"light"],[2048,1024,"dark"],[320,568,"light"],[390,844,"dark"]];
    for (const [width,height,theme] of cases.filter(([w]) => !process.env.STUDIO_VIEWPORT || w===Number(process.env.STUDIO_VIEWPORT))) {
        const phone=width<768, ctx=await browser.newContext({viewport:{width,height},hasTouch:phone,isMobile:phone,reducedMotion:"reduce",
            permissions:["clipboard-read","clipboard-write"]});
        const page=await ctx.newPage(), errors=[], writes=[], reads=[];
        page.on("pageerror",e=>{errors.push(e.message);console.error(e.message)}); page.setDefaultTimeout(120000);
        const press=async el=>{await el.scrollIntoViewIfNeeded(); const b=await el.boundingBox(); assert.ok(b && b.width && b.height); const x=b.x+b.width/2,y=b.y+b.height/2; if(phone) await page.touchscreen.tap(x,y); else await page.mouse.click(x,y);};
        const episodes=["A","B"].map((id,n)=>({id,canvasId:"canvas"+id,dramaId:"demo",episodeNumber:n+1,title:"测试集 "+id,fullPlot:"分镜正文"}));
        const error="TASK_FAILED: H3SLAAttention · unexpected node input\nFull engine diagnostic";
        let paused=true;
        const jobRows=Array.from({length:9},(_,i)=>({id:"seg:A:c"+i+":video",jobId:"job"+i,retryVersion:"rev"+i,episodeId:"A",
            segmentId:"c"+i,stage:"segment_video",label:"第 "+(i+1)+" 段",status:"failed",error}));
        await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
        await page.route("**/*",async r=>{
            const req=r.request(),u=new URL(req.url()),p=u.pathname;
            if(u.origin===origin && req.method()==="GET" && !/^\/(media|events|agent|api)\b/.test(p)) return r.continue();
            reads.push(p);let json={ok:true,folders:[{id:"demo",name:"示例",isDrama:true}],assets:[],tasks:[],projects:[],versions:[],logs:[],
                lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
            if(p==="/drama/projects/demo/episodes") json.episodes=episodes;
            if(p.endsWith("/pipeline/resume")) {writes.push(p);paused=false;}
            if(p.endsWith("/pipeline/status")) Object.assign(json,{pipelineState:paused?"paused":"running",pause:{paused,reason:"manual"},jobs:[],
                segmentJobs:jobRows,jobCounts:{running:0,queued:5,succeeded:33,failed:9,retryableFailed:9}});
            const ep=episodes.find(e=>p==="/drama/episodes/"+e.id||p.startsWith("/drama/episodes/"+e.id+"/"));
            if(ep){
                const segments=Array.from({length:ep.id==="A"?14:1},(_,i)=>({id:"c"+i,title:"段 "+(i+1),shot_ids:["shot"+i],mode:"T2VA",duration_frames:120,
                    state:ep.id==="B"?{}:i<9?{videoStatus:"failed",videoError:error}:i<13?{videoStatus:"queued"}:{videoStatus:"ready",selectedVideo:{state:"current",canvasRevision:1,nodeId:"h3",segmentId:"physical13",storageKey:"video:mock"}}}));
                if(p.endsWith("/production")) json.production={episodeId:ep.id,revision:1,draft:{director:{assets:{},source:{version:2,prompt_assembly:{version:2},
                    ledger:{contract_version:2},fps_num:24,fps_den:1,scenes:[],shots:segments.map((_,i)=>({id:"shot"+i,duration_frames:120,visual:"室内"})),segments}}}};
                if(p==="/drama/episodes/"+ep.id) Object.assign(json,{episode:ep,canvas:{id:ep.canvasId,revision:1,nodes:[{id:"h3",type:"minimax-h3:video",metadata:{segments:
                    segments.map((s,i)=>({id:"physical"+i,productionClipProjection:{targetId:s.id},prompt:"分镜 "+i,
                        status:s.state.videoStatus||"none",resultStorageKey:s.state.selectedVideo?.storageKey,errorDetails:s.state.videoError}))}}]}});
            }
            if(p.endsWith("/batches"))json.runs=[];
            if(req.method()==="POST" && !p.startsWith("/canvas/draft-sessions/") && !p.endsWith("/pipeline/resume")) writes.push(p);
            await r.fulfill({json});
        });
        const goto=id=>page.goto(origin+"/tests/studio-refresh.html?dramaId=demo&episodeId="+id+"&workspace=shots&theme="+theme,{waitUntil:"commit"});
        await goto("A");
        const issue=page.locator("[data-studio-episode-issues]"), board=page.locator("[data-studio-progress]"), footer=page.locator("[data-studio-global-queue-summary]");
        await issue.waitFor({timeout:240000}).catch(async(e)=>{console.log("URL",page.url(),"body",(await page.locator("body").innerText()).slice(0,3500),"requests",reads.slice(-20));throw e;});
        assert.equal(await issue.count(),1);assert.match(await issue.innerText(),/9 段失败/);
        assert.equal(await board.locator("[data-studio-episode-issues]").count(),1);
        assert.equal(await page.locator('[data-studio-banner="paused"],[data-studio-error-banner],[data-studio-current-error]').count(),0);
        assert.doesNotMatch(await board.innerText(),/H3SLAAttention/);
        if(process.env.STUDIO_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,"studio-status-"+width+".png")});
        assert.match(await board.locator('[data-studio-episode-count="waiting"]').innerText(),/4/);
        assert.ok(await board.getByLabel("视频 1/14").isVisible());
        if(phone)await press(page.locator('button[aria-controls="studio-controls"]'));
        const capsule=page.locator("[data-studio-capsule]");
        await press(capsule);await page.getByText(/已提交任务会继续/).waitFor();
        await press(capsule);
        if(phone)await press(page.locator('button[aria-controls="studio-controls"]'));
        if(phone) await press(issue); else {await issue.focus();await page.keyboard.press("Enter");}
        const dialog=page.getByRole("dialog"), list=dialog.locator("[data-studio-issue-list]");
        await list.waitFor();
        assert.match(await list.innerText(),/1、2、3、4、5、6、7、8、9/);
        assert.equal((await list.locator("pre").allTextContents()).filter(text=>text===error).length,1);
        await press(dialog.getByRole("button",{name:"复制详情"}));
        assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/Full engine diagnostic/);
        await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
        const failures=footer.locator("[data-studio-global-failures]");
        await press(failures);assert.equal(await page.getByRole("tab",{name:"失败",exact:true}).getAttribute("aria-selected"),"true");
        const retry=footer.getByRole("button",{name:"重试 9 个作业"});
        await press(retry);await page.getByRole("dialog").getByRole("button",{name:"确认重新排队"}).waitFor();
        await page.keyboard.press("Escape");
        await goto("B");await board.waitFor({timeout:240000});await page.locator('[data-segment="c0"]').waitFor();
        assert.equal(await issue.count(),0);assert.match(await footer.innerText(),/失败作业\s*9/);
        if(phone) await press(page.locator('button[aria-controls="studio-controls"]'));
        await press(page.getByRole("button",{name:"继续制作",exact:true}));await page.waitForFunction(()=>document.querySelector('[data-studio-capsule]')?.getAttribute('data-studio-capsule')!=="paused");
        assert.deepEqual(writes.filter(p=>p.includes("/pipeline/")),["/drama/demo/pipeline/resume"]);
        assert.deepEqual(writes.filter(p=>/generate|retry-job|\/runs$/.test(p)),[]);assert.deepEqual(errors,[]);
        await ctx.close();console.log(width+"×"+height+" "+theme+": grouped episode details, scoped failure queue, copy, retry review, pause/resume, switch episode OK");
    }
} finally {await browser?.close();await vite.close();if(!process.env.STUDIO_VITE_CACHE) await rm(cacheDir,{recursive:true,force:true});}

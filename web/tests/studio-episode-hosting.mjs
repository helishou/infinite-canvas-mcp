import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir=await mkdtemp(path.join(os.tmpdir(),"hosted-studio-"));
const server=await createServer({root:path.resolve(import.meta.dirname,".."),cacheDir,server:{port:0,host:"127.0.0.1",hmr:false},optimizeDeps:{entries:["tests/studio-refresh.html"],include:["dayjs","zustand/react/shallow"]}});
let browser;
try {
    await server.listen();
    const origin="http://127.0.0.1:"+server.httpServer.address().port;
    for (const mobile of [false,true]) {
        browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:process.env.CHROMIUM_TEST_ARGS?.split(" ").filter(Boolean)});
        const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:900},hasTouch:mobile,isMobile:mobile});
        const page=await context.newPage(), errors=[], writes=[], reads=[];
        page.on("pageerror",e=>errors.push(e.message));
        let run,model,loseStart=mobile,loseRetry=true,loseComp=true;
        const episodeId="ep0",base="/drama/episodes/ep0/production",url=origin+"/tests/studio-refresh.html?dramaId=demo&episodeId=ep0"+(mobile?"&theme=dark":"");
        const rows=Array.from({length:14},(_,i)=>({targetId:"target"+i,nodeId:"scene"+Math.floor(i/3),segmentId:"clip"+i,
            status:i<3?"succeeded":i===3?"running":i===4?"waiting":i<=6?"blocked":"queued",
            ...(i===4?{predecessorTargetId:"target3",dependency:"tail"}:{}),
            ...(i===5?{reason:"归档失败",retryable:true}:i===6?{reason:"上游回执未确认",uncertain:true}:{}),
            targetMetadata:{model:"planned-local",width:1920,height:1088,finalWidth:1920,finalHeight:1080},
            ...(i===0?{actualModel:"actual-worker",actualRequestSize:{width:1024,height:576,size:"1024x576"},actualWidth:864,actualHeight:480}:{})}));
        await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
        await page.route("**/*",async route=>{
            const req=route.request(),u=new URL(req.url()),p=u.pathname;
            if (u.origin===origin && !/^\/(media|agent|events|api)\b/.test(p) && req.method()==="GET") return route.continue();
            let json={ok:true,folders:[{id:"demo",isDrama:true,name:"Demo"}],assets:[],tasks:[],projects:[],versions:[],lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
            if (p==="/drama/projects/demo/episodes") json.episodes=[{id:episodeId,canvasId:"canvas0",episodeNumber:1,title:"Hosted example",fullPlot:"Scene"}];
            if (p===base) json.production={episodeId,revision:8,publishedVersion:0,draft:{director:{source:{shots:[],segments:[]}}}};
            if (p===base+"/batches" && req.method()==="GET") {reads.push(p);json.runs=run?[run,{...run,runId:"older",createdAt:"2026-12-01",status:"succeeded",hosted:{clips:rows.slice(0,1),autoRender:false,forceRegenerate:false}}]:[];}
            if (req.method()==="POST" && p.startsWith(base+"/")) {
                const body=req.postDataJSON();writes.push({p,body});
                if (p===base+"/runs") {
                    assert.equal(run,undefined,"no duplicate start after navigation or a lost response");
                    const {runId,idempotencyKey,...rest}=body;assert.ok(runId);assert.ok(idempotencyKey);
                    assert.deepEqual(rest,{version:0,expectedRevision:8,scope:"episode_clips",inputBasis:"canvas",targets:[],autoRender:true,forceRegenerate:true,videoSettings:{model,resolution:"1080p",aspectRatio:"16:9"}});
                    run={runId,episodeId,status:"running",createdAt:"2026-12-22",updatedAt:"2026-12-22",settings:{},plan:{},targets:[],submitted:[],
                        executionSnapshot:{inputBasis:"canvas",canvasRevision:9,planHash:"mock",warnings:[{targetId:"segment:target0",code:"REFERENCE_UNREVIEWED",message:"参考素材尚未审核，按当前选择生成"}]},
                        hosted:{forceRegenerate:true,autoRender:true,clips:rows}};
                    if(loseStart){loseStart=false;return route.abort("failed");}
                } else {
                    assert.ok(run);const prefix=base+"/batches/"+run.runId+"/";assert.ok(p.startsWith(prefix),p);
                    switch(p.slice(prefix.length)){
                        case "pause":run={...run,status:"paused",pauseRequested:true};break;
                        case "resume":run={...run,status:"running",pauseRequested:false};break;
                        case "retry-clip":
                            assert.equal(body.targetId,"target5");assert.ok(body.operationId);
                            if(loseRetry){loseRetry=false;return route.abort("failed");}
                            run={...run,hosted:{...run.hosted,clips:run.hosted.clips.map(c=>c.targetId==="target5"?{...c,status:"queued",retryable:false}:c)}};break;
                        case "retry-render":
                            assert.equal(run.hosted.composition.status,"failed");assert.ok(body.operationId);
                            if(loseComp){loseComp=false;return route.abort("failed");}
                            run={...run,status:"succeeded",hosted:{...run.hosted,composition:{status:"completed",jobId:"local",taskId:"concat1",storageKey:"final-mock.mp4"}}};break;
                        case "cancel":
                            run={...run,status:"running",hosted:{...run.hosted,cancelled:true,clips:run.hosted.clips.map(c=>c.status==="queued"?{...c,status:"cancelled"}:c)}};break;
                        default:assert.fail(p);
                    }
                }
                json={ok:true,run};
            }
            return route.fulfill({json});
        });
        await page.goto(url,{waitUntil:"commit"});
        const press = el => mobile ? el.tap() : el.click();
        const start=page.locator("[data-hosted-start]");
        if (mobile) {
            await page.setViewportSize({width:320,height:288});
            const toggle=page.getByRole("button",{name:"队列与整集托管"});
            await toggle.waitFor({timeout:120000}); await toggle.tap();
        }
        await start.waitFor({timeout:120000});await press(start);
        if (mobile) await page.setViewportSize({width:390,height:844});
        const dialog=page.getByRole("dialog");
        await dialog.getByLabel("已有成片").selectOption("true");
        const models=dialog.getByLabel("视频模型");assert.equal(await models.locator('option[value="__local_video_concat__"]').count(),0);
        await models.selectOption({index:1});model=await models.inputValue();assert.ok(model);
        await dialog.getByLabel("分辨率").selectOption("1080p");await dialog.getByLabel("画幅").selectOption("16:9");
        await press(dialog.getByRole("button",{name:"开始托管"}));
        const detail=page.locator("[data-hosted-run]"),clip=i=>detail.locator('[data-hosted-target="target'+i+'"]');
        await detail.waitFor();await dialog.waitFor({state:"hidden"});
        assert.deepEqual(await detail.locator("[data-hosted-target]").evaluateAll(ls=>ls.map(el=>el.getAttribute("data-hosted-target"))),rows.map(c=>c.targetId));
        assert.match(await page.locator("[data-hosted-summary]").innerText(),/3\s*\/\s*14/);
        assert.match(await clip(0).innerText(),/planned-local.*1920 × 1088/);assert.match(await clip(0).innerText(),/actual-worker.*864 × 480/);
        assert.match(await clip(0).innerText(),/引擎实发：1024 × 576/);
        assert.match(await clip(0).locator("[data-hosted-warning]").innerText(),/不阻断.*参考素材/);assert.match(await clip(0).locator("[data-hosted-row-status]").innerText(),/已就绪/);
        assert.match(await clip(4).innerText(),/等待第 4 段.*尾帧/);assert.match(await clip(4).innerText(),/待引擎回执/);
        assert.match(await clip(5).locator("[data-hosted-row-status]").innerText(),/失败/);assert.match(await clip(6).locator("[data-hosted-row-status]").innerText(),/待核对/);
        assert.equal(await clip(6).getByRole("button",{name:"重试此段"}).count(),0);
        const history=detail.getByLabel("切换本集托管记录");await history.selectOption("older");
        assert.equal(await detail.locator("[data-hosted-target]").count(),1);assert.equal(await start.count(),0);assert.equal(await page.locator('[data-studio-queue-row="older"]').count(),0);
        await history.selectOption(run.runId);const box=await detail.boundingBox();assert.ok(box && box.width<=(mobile?390:1440));
        await detail.locator('[data-hosted-control="pause"]').click();await detail.locator('[data-hosted-control="resume"]').waitFor();
        const before=writes.length;await page.evaluate(()=>{localStorage.clear();sessionStorage.clear()});await page.reload({waitUntil:"commit"});
        await page.locator("[data-hosted-summary]").click();await detail.locator('[data-hosted-control="resume"]').click();assert.equal(writes.length,before+1);
        const tryTwice=async(button)=>{
            await button.click();await page.locator("[data-hosted-episode] [role=alert]").waitFor();
            await button.click();await button.waitFor({state:"hidden"});
        };
        await tryTwice(clip(5).getByRole("button",{name:"重试此段"}));
        await press(detail.locator('[data-hosted-control="cancel"]'));await press(page.getByRole("dialog").getByRole("button",{name:"取消剩余"}));
        await page.waitForFunction(()=>document.querySelector("[data-hosted-summary]")?.textContent.includes("等待已提交段收尾"));
        assert.equal(await detail.locator("[data-hosted-control]").count(),0);
        assert.match(await clip(3).locator("[data-hosted-row-status]").innerText(),/运行中/);
        run={...run,runId:"composition",status:"failed",hosted:{...run.hosted,cancelled:false,clips:rows.map(c=>({...c,status:"succeeded",reason:undefined,retryable:false,uncertain:false})),composition:{status:"failed",jobId:"local",error:"容器编码失败"}}};
        await page.reload({waitUntil:"commit"});await page.locator("[data-hosted-summary]").click();const comp=detail.locator("[data-hosted-composition]");
        assert.match(await comp.innerText(),/容器编码失败/);await tryTwice(comp.getByRole("button",{name:"只重试合成"}));
        assert.match(await comp.getByRole("link",{name:"查看整集成片"}).getAttribute("href"),/final-mock.mp4/);
        for(const action of ["retry-clip","retry-render"]){const calls=writes.filter(w=>w.p.endsWith("/"+action));assert.equal(calls.length,2);assert.deepEqual(calls[0].body,calls[1].body);}
        assert.equal(writes.filter(w=>w.p===base+"/runs").length,1);assert.ok(reads.length>=2);assert.deepEqual(errors,[]);
        console.log(mobile?"390px touch/dark":"1440px desktop/light","14 stable clips, warning/receipts, idempotent controls, reload, render-only retry passed");
        await browser.close();browser=undefined;
    }
}finally{await browser?.close();await server.close();await rm(cacheDir,{recursive:true,force:true});}

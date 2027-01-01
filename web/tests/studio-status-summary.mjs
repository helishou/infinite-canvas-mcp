import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createServer, preview } from "vite";

// Exercise the actual Studio page. Intercept business traffic: this test never starts an engine.
const cacheDir = process.env.STUDIO_VITE_CACHE || await mkdtemp(path.join(os.tmpdir(), "studio-status-summary-"));
const productionBuild = process.env.STUDIO_PRODUCTION_DIST;
const vite = await (productionBuild ? preview({root:path.resolve(import.meta.dirname,".."),build:{outDir:productionBuild},preview:{host:"127.0.0.1",port:0}}) : createServer({root:path.resolve(import.meta.dirname,".."),cacheDir,server:{host:"127.0.0.1",port:0,hmr:false},
    optimizeDeps:{entries:["index.html","tests/studio-refresh.html"],include:["dayjs","zustand/react/shallow"]}}));
let browser;
try {
    if(!productionBuild) await vite.listen();
    const origin="http://127.0.0.1:"+vite.httpServer.address().port;
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:process.env.CHROMIUM_TEST_ARGS?.split(" ").filter(Boolean)});
    const realRoute = Boolean(productionBuild || process.argv.includes("--real-route"));
    const cases=[[2048,998,"dark",1],[1600,900,"light",1],[1440,900,"light",1],[1280,720,"light",1.25],[1152,720,"dark",1.25],[320,568,"light",1],[390,844,"dark",2]];
    for (const [width,height,theme,deviceScaleFactor] of cases.filter(([w]) => !process.env.STUDIO_VIEWPORT || w===Number(process.env.STUDIO_VIEWPORT))) {
        const phone=width<768, ctx=await browser.newContext({viewport:{width,height},hasTouch:phone,isMobile:phone,deviceScaleFactor,reducedMotion:"reduce",
            permissions:["clipboard-read","clipboard-write"]});
        await ctx.addInitScript(({theme})=>{
            if(location.protocol!=="http:")return;
            sessionStorage.setItem("backend-connection", JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"}));
            localStorage.setItem("infinite-canvas:theme_store", JSON.stringify({state:{theme},version:0}));
        }, {theme});
        const page=await ctx.newPage(), errors=[], writes=[], reads=[];
        page.on("pageerror",e=>{errors.push(e.message);console.error(e.message)}); page.setDefaultTimeout(120000);
        const press=el=>phone?el.tap():el.click();
        const episodes=["A","B"].map((id,n)=>({id,canvasId:"canvas"+id,dramaId:"demo",episodeNumber:n+1,title:"测试集 "+id,fullPlot:"分镜正文"}));
        const projects=episodes.map(e=>({id:e.canvasId,title:e.title,revision:1,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z",
            nodes:[],connections:[],chatSessions:[],activeChatId:null,backgroundMode:"lines",showImageInfo:false,globalPrompt:"",viewport:{x:0,y:0,k:1}}));
        const error="TASK_FAILED: H3SLAAttention · unexpected node input\nFull engine diagnostic";
        let paused=true, emptyQueue=false, longBudget=false, mixedQueue=false, auditQueue=false;
        const jobRows=Array.from({length:10},(_,i)=>({id:"seg:A:c"+i+":video",jobId:"job"+i,retryVersion:"rev"+i,episodeId:"A",
            segmentId:"c"+i,stage:"segment_video",label:"第 "+(i+1)+" 段",status:"failed",error}));
        // Real queued jobs own these physical Clips. A bare cached "queued"
        // status with no current receipt or scheduler job is not live work.
        const waitingRows=Array.from({length:3},(_,i)=>({id:"seg:A:c"+(10+i)+":video",jobId:"waiting-"+i,
            episodeId:"A",segmentId:"c"+(10+i),stage:"segment_video",status:"queued",
            canvasProjectId:"canvasA",canvasNodeId:"h3",canvasSegmentId:"physical"+(10+i)}));
        const auditFailed = { id:"script-failed", stage:"script", status:"failed", episodeId:"A", error:"改编失败", retryVersion:"rv1" };
        const auditScripts=[{ id:"script-running", stage:"script", status:"running", episodeId:"A", label:"正在改编" },
            { id:"script-queued", stage:"script", status:"queued", episodeId:"B", label:"等待改编" },
            auditFailed, { id:"script-done", stage:"script", status:"succeeded", episodeId:"B" }];
        const mixedRows=[
            {id:"seg:A:c11:prompts",jobId:"prompt-12",episodeId:"A",segmentId:"c11",stage:"prompts",label:"第1集 · 段 2 · 视频提示词",status:"running"},
            {id:"seg:B:c0:video",jobId:"b-history",episodeId:"B",segmentId:"c0",stage:"video",label:"第2集 · 段 99 · 视频",status:"succeeded"},
            {id:"seg:A:retired:video",jobId:"old-video",episodeId:"A",segmentId:"retired",stage:"video",label:"第1集 · 段 13 · 视频",status:"succeeded"},
        ];
        await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
        await page.route("**/*",async r=>{
            const req=r.request(),u=new URL(req.url()),p=u.pathname;
            if(u.origin===origin && req.method()==="GET" && !/^\/(media|events|agent|api)\b/.test(p)) return r.continue();
            reads.push(p);let json={ok:true,folders:[{id:"demo",name:"示例",isDrama:true}],assets:[],tasks:[],projects:[],versions:[],logs:[],
                lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
            if(p==="/config")json.token="fixture";
            if(p==="/canvas/projects")json.projects=projects;
            if(p==="/generation-logs" && u.searchParams.get("limit")==="60") json.logs=[{
                id:"home-output",projectId:"canvasA",status:"success",kind:"image",model:"fixture",
                prompt:"Home output",createdAt:"2026-01-01T00:00:00Z", outputs:[{mimeType:"image/png",url:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lWZkAAAAASUVORK5CYII="}]
            }];
            for (const project of projects) if(p==="/canvas/projects/"+project.id)json.project=project;
            if(p==="/drama/projects/demo/episodes") json.episodes=episodes;
            const canvasEpisode=episodes.find(e=>p.startsWith("/canvas/projects/"+e.canvasId+"/"));
            if(canvasEpisode && p.endsWith("/production-context")) json.context={role:"episode",owner:{kind:"episode",id:canvasEpisode.id},episodeId:canvasEpisode.id,dramaId:"demo",canvasId:canvasEpisode.canvasId};
            if(canvasEpisode && p.endsWith("/sync-character-assets")) Object.assign(json,{revision:1,operations:[],updated:0});
            if(mixedQueue && p==="/tasks" && u.searchParams.get("projectId")==="canvasA") json.tasks=[
                {id:"live-11",kind:"canvas-video",status:"running",nodeId:"h3",segmentId:"physical10",createdAt:"2026-12-24T09:00:00Z"},
                {id:"live-13",kind:"canvas-video",status:"queued",nodeId:"h3",segmentId:"physical12",createdAt:"2026-12-24T09:01:00Z"},
                {id:"parent-only",kind:"canvas-h3-run",status:"queued"},
                {id:"missing",kind:"canvas-video",status:"queued",nodeId:"different",segmentId:"physical12"},
            ];
            if(p.endsWith("/pipeline/resume")) {writes.push(p);paused=false;}
            if(p.endsWith("/pipeline/status")) Object.assign(json,{pipelineState:paused?"paused":"running",pause:{paused,reason:"manual"},jobs:[],
                segmentJobs:mixedQueue?[...jobRows,...mixedRows]:[...jobRows,...waitingRows],pipeline:{last_tick_at:"2026-12-23T05:17:21Z"},budget:{limitMicrocredits:800,spentMicrocredits:120,heldMicrocredits:9,exceeded:false},jobCounts:{running:0,queued:4,succeeded:33,failed:10,retryableFailed:10}});
            const ep=episodes.find(e=>p==="/drama/episodes/"+e.id||p.startsWith("/drama/episodes/"+e.id+"/"));
            if(ep){
                const counts=ep.id==="A"?[4,4,...Array(12).fill(3)]:[1];
                const from=i=>counts.slice(0,i).reduce((a,n)=>a+n,0);
                const shotAt=n=>({id:"shot"+n,duration_frames:72+(n===43?24:0),visual:"室内"});
                const segments=Array.from({length:ep.id==="A"?14:1},(_,i)=>({id:"c"+i,title:mixedQueue&&ep.id==="A"&&i===10?"湿发贴颊":mixedQueue&&ep.id==="A"&&i===12?"小腹近景":"段 "+(i+1),shot_ids:Array.from({length:counts[i]},(_,j)=>shotAt(from(i)+j).id),mode:"T2VA",duration_frames:Array.from({length:counts[i]},(_,j)=>shotAt(from(i)+j).duration_frames).reduce((a,n)=>a+n,0),
                    state:ep.id==="B"?{}:i<10?{videoStatus:"failed",videoError:error}:i<13?{videoStatus:"queued"}:{videoStatus:"stale",selectedVideo:{state:"stale",canvasRevision:1,nodeId:"h3",segmentId:"physical13",storageKey:"video:mock"}}}));
                if(p.endsWith("/production")) json.production={episodeId:ep.id,revision:1,draft:{director:{assets:{},source:{version:2,prompt_assembly:{version:2},
                    ledger:{contract_version:2},fps_num:24,fps_den:1,scenes:[],shots:Array.from({length:from(counts.length)},(_,i)=>shotAt(i)),segments}}}};
                if(p==="/drama/episodes/"+ep.id) Object.assign(json,{episode:ep,canvas:{id:ep.canvasId,revision:1,nodes:[{id:"h3",type:"minimax-h3:video",metadata:{segments:
                    segments.map((s,i)=>({id:"physical"+i,productionClipProjection:{targetId:s.id},prompt:"分镜 "+i,
                        status:s.state.videoStatus||"none",resultStorageKey:s.state.selectedVideo?.storageKey,errorDetails:s.state.videoError,
                        ...(mixedQueue&&ep.id==="A"&&i===10?{runtimeTaskId:"live-11"}:mixedQueue&&ep.id==="A"&&i===12?{runtimeTaskId:"live-13"}:{})}))}}]}});
            }
            if(p.endsWith("/batches"))json.runs=auditQueue ? [
                {runId:"batch-independent",episodeId:"A",version:1,targets:["segment:c8"],submitted:[],status:"failed",error:"批次写入失败"},
                {runId:"batch-summary",episodeId:"A",version:2,targets:["segment:c0"],submitted:[{id:"segment:c0",taskId:"receipt-0",status:"failed"}],status:"failed",error:"segment:c0: 子任务失败"}
            ]:[];
            if(req.method()==="POST" && !p.startsWith("/canvas/draft-sessions/") && !p.endsWith("/pipeline/resume")) writes.push(p);
            if(p.endsWith("/pipeline/status") && page.url().includes("episodeId=B")){
                json.jobCounts.running=2;json.jobCounts.queued=0;delete json.budget;delete json.pipeline;
            }
            if(longBudget && p.endsWith("/pipeline/status")) {
                json.budget={limitMicrocredits:9876543210,spentMicrocredits:12345678,heldMicrocredits:123456};
                Object.assign(json.jobCounts,{running:12345,queued:67890,succeeded:123456});
            }
            if(auditQueue && p.endsWith("/pipeline/status")) Object.assign(json, {
                jobs:auditScripts, inbox:[{ jobId:auditFailed.id,kind:"episode_error",severity:"error",episodeId:"A",stage:"script",detail:"改编失败",retryVersion:"rv1" }],
                segmentJobs: [{...jobRows[0],runtimeTaskId:"receipt-0"}, ...jobRows.slice(1), {...jobRows[0],id:"duplicate-job",runtimeTaskId:"receipt-0"}],
                jobCounts:{running:1,queued:1,succeeded:1,failed:15,retryableFailed:11}
            });
            if(auditQueue && p==="/generation-logs" && u.searchParams.get("limit")==="200") json.logs=[
                {id:"duplicate-log",runtimeTaskId:"receipt-0",projectId:"canvasA",nodeId:"h3",segmentId:"physical0",platform:"canvas-video",status:"failed",error,createdAt:"2026-12-24T05:00:00Z"},
                {id:"history-unowned",projectId:"canvasA",nodeId:"removed-node",platform:"canvas-image",status:"failed",error:"旧预设下线"}
            ];
            if(emptyQueue && p.endsWith("/pipeline/status")) Object.assign(json,{segmentJobs:[],jobs:[],jobCounts:{running:0,queued:0,succeeded:0,failed:0,retryableFailed:0},pipeline:{},budget:undefined});
            await r.fulfill({json});
        });
        const goto=id=>page.goto(origin+(realRoute?"/drama-studio?":"/tests/studio-refresh.html?testViewSwitcher=1&")+"dramaId=demo&episodeId="+id+"&workspace=shots&theme="+theme,{waitUntil:"commit"});
        await goto("A");
        const issue=page.locator("[data-studio-episode-issues]"), board=page.locator("[data-studio-progress]"), footer=page.locator("[data-studio-global-queue-summary]");
        await issue.waitFor({timeout:240000}).catch(async(e)=>{console.log("URL",page.url(),"body",(await page.locator("body").innerText()).slice(0,3500),"requests",reads.slice(-20));throw e;});
        assert.match(await board.locator("[data-studio-progress-toggle]").innerText(),/^44 镜$/);assert.equal(await issue.count(),1);assert.match(await issue.innerText(),/10 段失败/);
        assert.equal(await board.locator("[data-studio-episode-issues]").count(),1);
        assert.equal(await page.locator('[data-studio-banner="paused"],[data-studio-error-banner],[data-studio-current-error]').count(),0);
        assert.doesNotMatch(await board.innerText(),/H3SLAAttention/);
        assert.equal(await page.locator("[data-studio-episode-header] [data-studio-progress]").count(),0);
        assert.equal(await page.locator("[data-studio-segment-filter] [data-studio-progress]").count(),1);
        assert.equal(await page.locator("[data-studio-episode-header]").getByText(/查看.*段输入变化/).count(),0);
        if(width>=1280) {
            const metrics=await page.locator("[data-studio-episode-header]").evaluate(el=>{
                const rect=el.getBoundingClientRect();
                const controls=[...el.querySelectorAll("h2,[data-studio-workspace],[data-studio-detail-more]")].map(n=>n.getBoundingClientRect());
                return {height:rect.height,left:rect.left,right:rect.right,slots:controls.map(r=>({left:r.left,right:r.right,cy:r.y+r.height/2}))};
            });
            assert.ok(metrics.height<=52,"desktop episode header is one line: "+JSON.stringify(metrics));
            assert.ok(metrics.slots.every(r=>r.left>=metrics.left-1&&r.right<=metrics.right+1),"all controls remain inside header");
            assert.ok(Math.max(...metrics.slots.map(r=>r.cy))-Math.min(...metrics.slots.map(r=>r.cy))<=3,"title and navigation are on one line: "+JSON.stringify({width,...metrics}));
        }
        assert.equal(await page.locator("[data-studio-board-list] [data-studio-progress]").count(),0);
        assert.doesNotMatch(await board.innerText(),/14\/14|视频|已过期/);
        const wide=width>=1280;
        const totals=footer.locator("[data-studio-global-counts]");
        assert.match(await totals.innerText(),/运行中\s*0/);
        assert.match(await totals.innerText(),/等待中\s*4/);
        assert.match(await totals.innerText(),/已完成\s*33/);
        assert.match(await footer.locator("[data-studio-global-failures]").innerText(),/失败作业\s*10/);
        assert.equal(await footer.locator("[data-studio-last-tick] time").getAttribute("datetime"),"2026-12-23T05:17:21Z");
        assert.match(await footer.locator("[data-studio-budget]").innerText(),/120.*800.*已冻结\s*9/s);
        const first=page.locator("[data-studio-segment-board] [data-segment]").first(); await first.waitFor(); await page.evaluate(()=>document.fonts.ready);
        const firstRect=await first.boundingBox(),footRect=await page.locator("[data-studio-queue-bar]").boundingBox();
        console.log("GEOMETRY", JSON.stringify({width,height,firstCardY:firstRect.y,footerTop:footRect.y,visibleBoardHeight:footRect.y-firstRect.y}));
        if(wide){
            assert.ok(footRect.height<=40,"desktop footer remains a single compact line");
            assert.ok((await totals.boundingBox()).x>=8,"project counters start at the full-width footer inset");
            assert.ok((await footer.locator("[data-studio-budget]").boundingBox()).x>width*.55,"keep budget near the right");
            for(const el of [totals,footer.locator("[data-studio-global-failures]"),footer.locator("[data-studio-last-tick]"),footer.locator("[data-studio-budget]")]){
                const box=await el.boundingBox(); assert.ok(box && box.y>=footRect.y && box.y+box.height<=height && box.x+box.width<width);
            }
        }
        for(const el of [board, first, footer]) {const box=await el.boundingBox();assert.ok(box.x>=-1 && box.x+box.width<=width+1); }
        if(process.env.STUDIO_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,"studio-status-"+width+".png")});
        const queue=page.locator("[data-studio-queue-toggle]"), q0=await queue.boundingBox();
        assert.ok(width-q0.x-q0.width<=16 && height-q0.y-q0.height<=6,"queue toggle at viewport bottom right");
        const summarySnapshot=()=>footer.evaluate(el=>({html:el.innerHTML,text:el.innerText,scrollLeft:el.scrollLeft,
            boxes:[el,...el.querySelectorAll('[data-studio-queue-count],[data-studio-global-failures],[data-studio-queue-retry],[data-studio-last-tick],[data-studio-budget]')].map(n=>{const r=n.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})}));
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"footer must not cause horizontal page overflow");
        const beforeSummary=await summarySnapshot();
        const originalSummary=await footer.elementHandle();
        const originalRetry=await footer.locator("[data-studio-queue-retry]").elementHandle();
        const original=await queue.elementHandle(); await queue.focus();
        const samePoint=async()=>{const x=q0.x+q0.width/2,y=q0.y+q0.height/2; if(phone)await page.touchscreen.tap(x,y);else await page.mouse.click(x,y);};
        for(const open of [true,false,true,false]){
            await samePoint();assert.equal(await queue.getAttribute("aria-expanded"),String(open));
            assert.deepEqual(await summarySnapshot(),beforeSummary,"opening or closing only changes the list and arrow");
            assert.ok(await footer.evaluate((el,initial)=>el===initial,originalSummary),"summary DOM is persistent");
            assert.ok(await footer.locator("[data-studio-queue-retry]").evaluate((el,initial)=>el===initial,originalRetry),"retry DOM is persistent");
            assert.deepEqual(await queue.boundingBox(),q0,"expand/collapse must not change hit rectangle");
            assert.ok(await queue.evaluate((el,initial)=>el===initial,original),"preserve the focused DOM button");
            if(open) {
                const container=page.locator("[data-studio-queue-bar]"), queuePanel=page.locator("[data-studio-queue-panel]"), list=queuePanel.locator("[data-studio-queue-list]"), row=list.locator("[data-studio-queue-row]").first();
                const [bar,panel,listBox,rowBox,rail]=await Promise.all([container,queuePanel,list,row,page.locator("#studio-episodes")].map(el=>el.boundingBox()));
                // Check the content and actual row, not just the outer footer.
                // A sidebar-width indentation can leave the outer footer looking full-width.
                for(const [label,box,inset] of [["footer",bar,0],["panel",panel,0],["list",listBox,16],["row",rowBox,16]]){
                    assert.ok(box && box.x>=-1 && box.x<=inset+1 && box.x+box.width>=width-inset-1 && box.x+box.width<=width+1,
                        label+" must span the viewport: "+JSON.stringify(box));
                }
                if(rail)assert.ok(rail.y+rail.height<=bar.y+1,"expansion must shrink the episode rail rather than covering it");
                const workArea=await page.locator("#studio-episodes").evaluate(el=>{
                    const b=el.parentElement.getBoundingClientRect();
                    return {top:b.top,bottom:b.bottom,height:b.height};
                });
                assert.ok(workArea.bottom<=bar.y+1,"the workspace must give the queue its own area, even on short screens");
                if(wide)assert.ok((await first.boundingBox()).y<bar.y,"desktop board stays in view above the queue");
                console.log("FULL WIDTH",width,JSON.stringify({panel,list:listBox,row:rowBox,footer:bar}));
            }else{
                assert.equal(await page.locator("[data-studio-queue-panel]").count(),0);
                assert.deepEqual(await page.locator("[data-studio-queue-bar]").boundingBox(),footRect,"collapse restores the original allocation");
            }
            if(open && process.env.STUDIO_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,"queue-open-"+width+".png")});
        }
        if(phone){
            await footer.evaluate(el=>{el.scrollLeft=el.scrollWidth;});
            const scrolled=await summarySnapshot();assert.ok(scrolled.scrollLeft>0,"all mobile footer fields remain reachable");
            await samePoint();assert.deepEqual(await summarySnapshot(),scrolled);
            await samePoint();assert.deepEqual(await summarySnapshot(),scrolled);
            await footer.evaluate(el=>{el.scrollLeft=0;});
        }
        await queue.focus(); for(const key of ["Enter","Space"]) {await page.keyboard.press(key);assert.ok(await queue.evaluate(el=>document.activeElement===el),key+" moved focus: "+await page.evaluate(()=>document.activeElement?.outerHTML.slice(0,600)));}
        assert.equal(await queue.getAttribute("aria-expanded"),"false");
        // Same mounted episode, driven by the existing production polling interval.
        if(width===2048){
            const anchorBoxes=beforeSummary.boxes;
            longBudget=true;
            await footer.locator("[data-studio-budget]").filter({hasText:"9876543210"}).waitFor({timeout:45000});assert.deepEqual(await queue.boundingBox(),q0);
            assert.match(await totals.innerText(),/运行中\s*12345/);
            assert.deepEqual((await summarySnapshot()).boxes,anchorBoxes);
            emptyQueue=true;
            await footer.locator("[data-studio-budget]").filter({hasText:"已用 —"}).waitFor({timeout:45000});assert.deepEqual(await queue.boundingBox(),q0);
            await footer.locator('[data-studio-queue-retry]:disabled').waitFor();
            assert.deepEqual((await summarySnapshot()).boxes,anchorBoxes);
            emptyQueue=false;longBudget=false;
            await footer.locator("[data-studio-budget]").filter({hasText:"800"}).waitFor({timeout:45000});assert.deepEqual(await queue.boundingBox(),q0);
            assert.deepEqual((await summarySnapshot()).boxes,anchorBoxes);
            await first.focus();await page.keyboard.press("Enter");await page.getByRole("dialog").waitFor();await page.keyboard.press("Escape");await page.getByRole("dialog").waitFor({state:"hidden"});
            console.log("Live counts/budget changes preserve the same anchor; Enter on a shot still opens its editor.");
        }
        const studio=page.getByTestId("workspace-view-production"), canvas=page.getByTestId("workspace-view-canvas");
        const switchMetrics = () => page.getByTestId("workspace-view-switcher").evaluate(group => {
            const rect = node => { const {x,y,width,height}=node.getBoundingClientRect(); return {x,y,width,height}; };
            const geometry = node => {
                const css = getComputedStyle(node);
                return {rect:rect(node), fontSize:css.fontSize, lineHeight:css.lineHeight, fontWeight:css.fontWeight,
                    padding:css.padding,borderWidth:css.borderWidth,gap:css.gap,alignItems:css.alignItems,justifyContent:css.justifyContent};
            };
            return {pill:rect(group), buttons:[...group.querySelectorAll("button")].map(button => ({
                ...geometry(button), icon:rect(button.querySelector("svg")),
                label:button.querySelector("span") ? geometry(button.querySelector("span")) : null,
                text:button.textContent, visible:button.getClientRects().length>0,
            }))};
        });
        const metrics0=await switchMetrics();
        const s0=await studio.boundingBox(), c0=await canvas.boundingBox();
        if(realRoute){
            await page.locator("[data-workspace-header]").waitFor();
            const hit = el=>el.evaluate(n=>{const b=n.getBoundingClientRect();return n.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));});
            for(const item of [studio,canvas,...await page.locator("[data-workspace-header] :is(button,a):visible").all()]){
                assert.ok(await hit(item),"actual top navigation action is covered: "+await item.evaluate(el=>el.outerHTML.slice(0,180)));
            }
            if(phone){
                const menu=page.locator("[data-workspace-header] [aria-controls=workspace-navigation-drawer]");
                await menu.tap();const drawer=page.getByRole("dialog").filter({has:page.locator("a[href='/rules']")});
                await drawer.waitFor();await drawer.locator("a[href='/rules']").waitFor();await drawer.locator(".ant-drawer-close").tap();await drawer.waitFor({state:"hidden"});
            }
        }
        assert.equal(await page.locator('[data-studio-episode-header] [aria-label="切换矩阵视图"]').count(),0);
        const sw=await page.getByTestId("workspace-view-switcher").boundingBox();
        const title=await page.locator(".studio-command-header").boundingBox();
        assert.ok(Math.abs(sw.x+sw.width/2-width/2)<=1 && Math.abs(sw.y-title.y-5)<=1,"viewport-centered floating switcher in the existing Studio row");
        if(realRoute){
            const appNav=page.locator("[data-workspace-header]");
            const navBox=await appNav.boundingBox();
            assert.ok(sw.y>=navBox.y+navBox.height,"must not cover app navigation");
            if(width>=1024){
                const navLabels=await appNav.locator("nav[aria-label] a span:visible").allTextContents();
                for(const label of ["项目","短剧制作","自由画布","资源库","工作流","技能","学习规则"]) assert.ok(navLabels.includes(label),"primary navigation label remains visible: "+label);
            }
        }
        if(phone){assert.ok(s0.height>=44 && c0.height>=44 && s0.width>=44 && c0.width>=44);}
        if(wide){assert.equal(await studio.innerText(),"制作台");assert.equal(await canvas.innerText(),"画布");}
        if(realRoute)await press(canvas);else {await canvas.focus();await page.keyboard.press("Enter");}await page.locator("[data-workbench-canvas]:visible [data-canvas-project-id]").waitFor({timeout:120000}).catch(async error=>{
            console.error("Canvas after keyboard switch:",await page.locator("[data-workbench-canvas]:visible").allTextContents(),await canvas.getAttribute("aria-pressed"),await page.locator('[role="dialog"]:visible').allTextContents(),reads.slice(-16));throw error;
        });
        assert.deepEqual(await studio.boundingBox(),s0);assert.deepEqual(await canvas.boundingBox(),c0);
        const canvasMetrics=await switchMetrics();
        console.log("SWITCH GEOMETRY",JSON.stringify({width,height,deviceScaleFactor,before:metrics0,after:canvasMetrics}));
        assert.deepEqual(canvasMetrics,metrics0,"only pressed styling may change; switcher typography, icons and hitboxes stay fixed");
        assert.equal(await canvas.getAttribute("aria-pressed"),"true");
        assert.ok(await canvas.evaluate(el=>el===document.activeElement),"keyboard focus follows the active control in the canvas dialog");
        const surface=page.locator("[data-workbench-canvas]:visible [data-canvas-project-id]");
        await surface.locator("[data-production-canvas-picker]").waitFor();
        const firstCanvasButton=surface.locator("button:visible").first();
        await firstCanvasButton.waitFor();
        const topbar=await surface.boundingBox();
        const reachable=await firstCanvasButton.evaluate(el=>{const b=el.getBoundingClientRect();return el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));});
        assert.ok(reachable,"first canvas action remains reachable");
        assert.ok(topbar.y<=1,"canvas must start at viewport top without a spacer");
        for(const btn of await surface.locator("[data-canvas-topbar] button:visible").all()){
            const hit=await btn.evaluate(el=>{const b=el.getBoundingClientRect();return b.width<=0||el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));});
            assert.ok(hit,"canvas action is obscured: "+(await btn.getAttribute("aria-label")||await btn.textContent()));
        }
        if(process.env.STUDIO_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,"canvas-switch-"+width+".png")});
        await page.keyboard.press("Shift+Tab");assert.ok(await studio.evaluate(el=>el===document.activeElement));await page.keyboard.press("Enter");
        await page.locator("[data-workbench-canvas]:visible").waitFor({state:"hidden"});
        assert.equal(await studio.getAttribute("aria-pressed"),"true");assert.deepEqual(await studio.boundingBox(),s0);
        assert.deepEqual(await switchMetrics(),metrics0,"return switch is geometrically identical");
        await press(canvas);
        await page.locator("[data-workbench-canvas]:visible [data-canvas-project-id]").waitFor({timeout:30000});
        assert.deepEqual(await switchMetrics(),metrics0,"opening an already-mounted canvas preserves the switch");
        await press(studio);
        await page.locator("[data-workbench-canvas]:visible").waitFor({state:"hidden"});
        assert.deepEqual(await switchMetrics(),metrics0);
        console.log("STABLE CONTROLS",JSON.stringify({width,height,queue:q0,studio:s0,canvas:c0,canvasToolsTop:topbar.y}));
        const toggle=board.locator("[data-studio-progress-toggle]"); await press(toggle);
        const details=page.locator("[data-studio-progress-details]:visible"); await details.waitFor();
        assert.match(await details.locator('[data-studio-episode-count="waiting"]').innerText(),/3/);
        assert.match(await details.innerText(),/14 段 · 44 镜/);
        assert.equal(await details.getByText("当前有效视频",{exact:true}).locator("xpath=following-sibling::dd[1]").textContent(),"0/14");
        assert.equal(await details.getByText("已选可播放视频（含历史版）",{exact:true}).locator("xpath=following-sibling::dd[1]").textContent(),"1/14");
        await press(toggle); await details.waitFor({state:"hidden"});
        if(phone)await press(page.locator('button[aria-controls~="studio-controls"]'));
        const capsule=page.locator("[data-studio-capsule]");
        await press(capsule);await page.getByText(/已提交任务会继续/).waitFor();
        await press(capsule);
        if(phone)await press(page.locator('button[aria-controls~="studio-controls"]'));
        if(phone) await press(issue); else {await issue.focus();await page.keyboard.press("Enter");}
        const dialog=page.getByRole("dialog"), list=dialog.locator("[data-studio-issue-list]");
        await list.waitFor();
        assert.match(await list.innerText(),/1、2、3、4、5、6、7、8、9、10/);
        assert.equal((await list.locator("pre").allTextContents()).filter(text=>text===error).length,1);
        await press(dialog.getByRole("button",{name:"复制详情"}));
        assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/Full engine diagnostic/);
        await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
        // Retry must work from the collapsed strip, including at touch widths.
        const retryBeforeOpen=footer.getByRole("button",{name:"重试 10 个作业"});
        if(await queue.getAttribute("aria-expanded")==="true")await press(queue);
        await press(retryBeforeOpen);await page.getByRole("dialog").getByRole("button",{name:"确认重新排队"}).waitFor();
        assert.equal(await queue.getAttribute("aria-expanded"),"false");
        await page.keyboard.press("Escape");await page.getByRole("dialog").waitFor({state:"hidden"});
        const failures=footer.locator("[data-studio-global-failures]");
        await press(failures);assert.equal(await page.getByRole("tab",{name:"失败",exact:true}).getAttribute("aria-selected"),"true");
        assert.equal(await page.locator("[data-studio-queue-row]").count(),10,"failure summary equals the actual unpaginated failed-tab rows");
        const retry=footer.getByRole("button",{name:"重试 10 个作业"});
        await press(retry);await page.getByRole("dialog").getByRole("button",{name:"确认重新排队"}).waitFor();
        await page.keyboard.press("Escape");
        await goto("B");await board.waitFor({timeout:240000});await page.locator('[data-segment="c0"]').waitFor();
        assert.equal(await issue.count(),0);
        assert.match(await footer.innerText(),/失败作业\s*10/);
        assert.match(await totals.innerText(),/运行中\s*2/);
        assert.match(await totals.innerText(),/等待中\s*0/);
        assert.equal(await footer.locator("[data-studio-budget]").innerText(),"已用 —");
        assert.match(await footer.locator("[data-studio-last-tick]").innerText(),/上次调度\s*—/);
        await press(page.locator("[data-studio-queue-toggle]"));assert.match(await footer.innerText(),/失败作业\s*10/);await press(page.locator("[data-studio-queue-toggle]"));
        if(phone) await press(page.locator('button[aria-controls~="studio-controls"]'));
        await press(page.getByRole("button",{name:"继续制作",exact:true}));await page.waitForFunction(()=>document.querySelector('[data-studio-capsule]')?.getAttribute('data-studio-capsule')!=="paused");
        assert.deepEqual(writes.filter(p=>p.includes("/pipeline/")),["/drama/demo/pipeline/resume"]);
        assert.deepEqual(writes.filter(p=>/generate|retry-job|\/runs$/.test(p)),[]);assert.deepEqual(errors,[]);
        if(width===1440){
            mixedQueue=true;
            await goto("A");await board.waitFor();await press(queue);
            const rows=page.locator("[data-studio-queue-list]");
            const checkTitle=async(id,title)=>{
                const row=rows.locator(`[data-studio-queue-row="${id}"]`);
                await row.waitFor();await page.waitForFunction(({id,title})=>document.querySelector(`[data-studio-queue-row="${id}"]`)?.title===title,{id,title});
            };
            await checkTitle("canvas:live-11","第1集 · 第11段 · 湿发贴颊 · 视频");
            await checkTitle("canvas:live-13","第1集 · 第13段 · 小腹近景 · 视频");
            await checkTitle("seg:A:c11:prompts","第1集 · 第12段 · 提示词");
            await checkTitle("seg:B:c0:video","第2集 · 第1段 · 视频");
            await checkTitle("seg:A:retired:video","第1集 · 原第13段 · 视频");
            await checkTitle("canvas:parent-only","第1集 · H3 视频批次");
            assert.equal(await rows.locator('[data-studio-queue-row="canvas:missing"]').count(),0,"detached foreign node task does not appear as a current Clip");
            const failTitles=await rows.locator("[title]").evaluateAll(els=>els.filter(e=>e.matches("[data-studio-queue-row]")).map(e=>e.title));
            assert.ok(failTitles.includes("第1集 · 第1段 · 视频"),"state-derived failure has the same formal number");
            assert.equal(await page.locator("[data-studio-queue-row]").count(),16);
            if(process.env.STUDIO_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,"queue-mixed-labels-"+width+".png")});
            mixedQueue=false;
            // New snapshot: formal script failures (including duplicate inbox data), a duplicate
            // physical-Clip log, independent and aggregate batches, and unreturned backend jobs.
            auditQueue=true;
            await goto("A");await board.waitFor();
            const counts=footer.locator("[data-studio-global-counts]");
            await counts.locator('[data-studio-queue-count="running"]').filter({hasText:"1"}).waitFor();
            assert.match(await counts.innerText(),/运行中\s*1/);
            assert.match(await counts.innerText(),/等待中\s*1/);
            assert.match(await counts.innerText(),/已完成\s*1/);
            await footer.locator("[data-studio-global-failures]").filter({hasText:"12+"}).waitFor();
            await press(queue);
            await page.getByRole("tab",{name:"进行中",exact:true}).click();
            const activeIds = await page.locator("[data-studio-queue-row]").evaluateAll(els=>els.map(el=>el.dataset.studioQueueRow).sort());
            assert.deepEqual(activeIds,["pipeline:script-queued","pipeline:script-running"]);
            await press(footer.locator("[data-studio-global-failures]"));
            assert.match(await page.locator("[data-studio-queue-unlisted-failures]").innerText(),/4 个后端失败作业/);
            assert.equal(await page.locator("[data-studio-queue-row]").count(),12);
            assert.equal(await page.locator('[data-studio-queue-row="batch-independent"]').count(),1);
            assert.equal(await page.locator('[data-studio-queue-row="batch-summary"]').count(),0);
            await page.getByRole("tab",{name:"全部",exact:true}).click();
            await page.locator('[data-studio-queue-row="batch-summary"]').waitFor();
            assert.match(await page.locator('[data-studio-queue-row="batch-summary"]').innerText(),/批次汇总/);
            assert.equal(await page.locator('[data-studio-queue-row="duplicate-job"]').count(),0);
            await press(queue);
            assert.match(await footer.innerText(),/失败作业\s*12\+/);
            await press(footer.getByRole("button",{name:"重试 11 个作业"}));
            const confirm=page.getByRole("dialog"); await confirm.getByRole("button",{name:"确认重新排队"}).waitFor();
            assert.match(await confirm.innerText(),/重新排队 11 项/);
            await page.keyboard.press("Escape");await confirm.waitFor({state:"hidden"});
            // Confirmation is deliberately not accepted: this browser test never sends a generation or retry.
            assert.deepEqual(writes.filter(p=>/generate|retry-job|\/runs$/.test(p)),[]);
            console.log("QUEUE TRUTH: 12 displayed failures + 4 unlisted; 11 executable jobs; exact script rows; batch summary only in history.");
            auditQueue=false;
        }
        emptyQueue=true;await goto("B");await board.waitFor();await queue.waitFor();
        const emptyBox=await queue.boundingBox();await press(queue);assert.deepEqual(await queue.boundingBox(),emptyBox);await press(queue);
        if(phone) {
            await page.setViewportSize({width,height:350});await page.locator('[data-studio-queue-bar][data-short="true"]').waitFor();
            const shortBox=await queue.boundingBox();await press(queue);assert.deepEqual(await queue.boundingBox(),shortBox);await press(queue);
        }
        if (realRoute && (width === 1440 || width === 390)) {
            if (phone) await page.setViewportSize({width,height});
            await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
            await page.getByTestId("creative-launch-pad").waitFor();
            assert.equal(await page.getByTestId("workspace-view-switcher").count(), 0, "neutral homepage should not have a switcher");
            const tile = page.locator('section[aria-label="最近生成"] button.ch-output-card').first();
            await tile.waitFor({ timeout: 30000 });
            await press(tile);
            await press(page.getByRole("button", {name:"打开来源画布",exact:true}));
            await page.locator("[data-workbench-canvas]:visible [data-canvas-project-id]").waitFor({ timeout: 30000 });
            const homeMetrics = await switchMetrics();
            assert.deepEqual(homeMetrics, metrics0, "canvas reached from the homepage uses the same geometry and labels as Studio");
            await press(page.getByTestId("workspace-view-production"));
            await page.waitForURL(url => url.pathname === "/drama-studio");
            await page.locator("[data-drama-studio]").waitFor();
            await page.locator("[data-workbench-canvas]:visible").waitFor({state:"hidden"});
            assert.deepEqual(await switchMetrics(), metrics0, "homepage canvas can switch directly to production without visual drift");
            console.log("HOME SWITCH GEOMETRY", width, JSON.stringify(homeMetrics.pill));
        }
        await ctx.close();console.log(width+"×"+height+" "+theme+": grouped episode details, scoped failure queue, copy, retry review, pause/resume, switch episode OK");
    }
} finally {await browser?.close();if(productionBuild)await new Promise(resolve=>vite.httpServer.close(resolve));else await vite.close();if(!process.env.STUDIO_VITE_CACHE) await rm(cacheDir,{recursive:true,force:true});}

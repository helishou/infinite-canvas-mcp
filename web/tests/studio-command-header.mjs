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
    const realRoute = true;
    const cases=[[2560,1080,"dark"],[2023,930,"dark"],[1920,1080,"light"],[1600,900,"light"],[1440,900,"light"],[1366,768,"light"],[1280,800,"light"],[1024,768,"light"],[820,700,"light"],[390,844,"dark"],[320,568,"light"]];
    for (const [width,height,theme] of cases.filter(([w]) => !process.env.STUDIO_VIEWPORT || w===Number(process.env.STUDIO_VIEWPORT))) {
        const phone=width<768, ctx=await browser.newContext({viewport:{width,height},hasTouch:phone,isMobile:phone,deviceScaleFactor:width===2023?1.25:1,reducedMotion:"reduce",
            permissions:["clipboard-read","clipboard-write"]});
        await ctx.addInitScript(({theme})=>{
            if(location.protocol!=="http:")return;
            sessionStorage.setItem("backend-connection", JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"}));
            localStorage.setItem("infinite-canvas:theme_store", JSON.stringify({state:{theme},version:0}));
        }, {theme});
        const page=await ctx.newPage(), errors=[], writes=[], reads=[];
        page.on("pageerror",e=>{errors.push(e.message);console.error(e.message)}); page.setDefaultTimeout(20000);
        const press=el=>phone?el.tap():el.click();
        const episodes=["A","B"].map((id,n)=>({id,canvasId:"canvas"+id,dramaId:"demo",episodeNumber:n+1,title:"测试集 "+id,fullPlot:"分镜正文"}));
        const projects=episodes.map(e=>({id:e.canvasId,title:e.title,revision:1,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z",
            nodes:[],connections:[],chatSessions:[],activeChatId:null,backgroundMode:"lines",showImageInfo:false,globalPrompt:"",viewport:{x:0,y:0,k:1}}));
        const error="TASK_FAILED: H3SLAAttention · unexpected node input\nFull engine diagnostic";
        let paused=false, awaiting=false;
        const jobRows=Array.from({length:10},(_,i)=>({id:"seg:A:c"+i+":video",jobId:"job"+i,retryVersion:"rev"+i,episodeId:"A",
            segmentId:"c"+i,stage:"segment_video",label:"第 "+(i+1)+" 段",status:"failed",error}));
        await page.routeWebSocket("**/*",ws=>ws.url().startsWith(origin.replace("http:","ws:")+"/?")?ws.connectToServer():ws.close());
        await page.route("**/*",async r=>{
            const req=r.request(),u=new URL(req.url()),p=u.pathname;
            if(u.origin===origin && req.method()==="GET" && !/^\/(media|events|agent|api)\b/.test(p)) return r.continue();
            reads.push(p);let json={ok:true,folders:[{id:"demo",name:"万妖姬录传：龙宫深处与九重天的旷世决战（超级超长剧目名称完整保存）",isDrama:true}],assets:[],tasks:[],projects:[],versions:[],logs:[],
                lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
            if(p==="/config")json.token="fixture";
            if(p==="/canvas/projects")json.projects=projects;
            for (const project of projects) if(p==="/canvas/projects/"+project.id)json.project=project;
            if(p==="/drama/projects/demo/episodes") json.episodes=episodes;
            if(p==="/drama/demo/planning/chapters")json.chapters=Array.from({length:888},(_,i)=>({id:"ch"+i,chapterIndex:i+1,title:"原著章节"+(i+1),chars:3100}));
            const canvasEpisode=episodes.find(e=>p.startsWith("/canvas/projects/"+e.canvasId+"/"));
            if(canvasEpisode && p.endsWith("/production-context")) json.context={role:"episode",owner:{kind:"episode",id:canvasEpisode.id},episodeId:canvasEpisode.id,dramaId:"demo",canvasId:canvasEpisode.canvasId};
            if(canvasEpisode && p.endsWith("/sync-character-assets")) Object.assign(json,{revision:1,operations:[],updated:0});
            if(p.endsWith("/pipeline/pause")) {writes.push(p);paused=true;}
            if(p.endsWith("/pipeline/resume")) {writes.push(p);paused=false;}
            if(p.endsWith("/pipeline/status")) Object.assign(json,{pipelineState:paused?"paused":"running",pause:{paused,reason:"manual"},jobs:awaiting?[{id:"script",episodeId:"B",stage:"script",status:"succeeded"},{id:"assets",episodeId:"B",stage:"assets",status:"queued"}]:[],
                segmentJobs:jobRows,pipeline:{status:paused?"paused":"running",media_mode:awaiting?"manual":"auto",last_tick_at:"2026-12-23T05:17:21Z"},budget:{limitMicrocredits:800,spentMicrocredits:120,heldMicrocredits:9,exceeded:false},jobCounts:{running:0,queued:4,succeeded:33,failed:10,retryableFailed:10}});
            const ep=episodes.find(e=>p==="/drama/episodes/"+e.id||p.startsWith("/drama/episodes/"+e.id+"/"));
            if(ep){
                const counts=ep.id==="A"?[4,4,...Array(12).fill(3)]:[1];
                const from=i=>counts.slice(0,i).reduce((a,n)=>a+n,0);
                const shotAt=n=>({id:"shot"+n,duration_frames:72+(n===43?24:0),visual:"室内"});
                const segments=Array.from({length:ep.id==="A"?14:1},(_,i)=>({id:"c"+i,title:"段 "+(i+1),shot_ids:Array.from({length:counts[i]},(_,j)=>shotAt(from(i)+j).id),mode:"T2VA",duration_frames:Array.from({length:counts[i]},(_,j)=>shotAt(from(i)+j).duration_frames).reduce((a,n)=>a+n,0),
                    state:ep.id==="B"?{}:i<10?{videoStatus:"failed",videoError:error}:i<13?{videoStatus:"queued"}:{videoStatus:"stale",selectedVideo:{state:"stale",canvasRevision:1,nodeId:"h3",segmentId:"physical13",storageKey:"video:mock"}}}));
                if(p.endsWith("/production")) json.production={episodeId:ep.id,revision:1,draft:{director:{assets:{},source:{version:2,prompt_assembly:{version:2},
                    ledger:{contract_version:2},fps_num:24,fps_den:1,scenes:[],shots:Array.from({length:from(counts.length)},(_,i)=>shotAt(i)),segments}}}};
                if(p==="/drama/episodes/"+ep.id) Object.assign(json,{episode:ep,canvas:{id:ep.canvasId,revision:1,nodes:[{id:"h3",type:"minimax-h3:video",metadata:{segments:
                    segments.map((s,i)=>({id:"physical"+i,productionClipProjection:{targetId:s.id},prompt:"分镜 "+i,
                        status:s.state.videoStatus||"none",resultStorageKey:s.state.selectedVideo?.storageKey,errorDetails:s.state.videoError}))}}]}});
            }
            if(p.endsWith("/batches"))json.runs=[];
            if(req.method()==="POST" && !p.startsWith("/canvas/draft-sessions/") && !p.endsWith("/pipeline/resume") && !p.endsWith("/pipeline/pause")) writes.push(p);
            await r.fulfill({json});
        });
        const goto=id=>page.goto(origin+(realRoute?"/drama-studio?":"/tests/studio-refresh.html?testViewSwitcher=1&")+"dramaId=demo&episodeId="+id+"&workspace=shots&theme="+theme,{waitUntil:"commit"});
        await goto("A");
        const issue=page.locator("[data-studio-episode-issues]");
        await issue.waitFor({timeout:240000}).catch(async(e)=>{console.log("URL",page.url(),"body",(await page.locator("body").innerText()).slice(0,3500),"requests",reads.slice(-20));throw e;});
        const header=page.locator(".studio-command-header");
        if(phone) await page.locator('[aria-controls~="studio-controls"]').tap();
        await page.locator("[data-studio-release-all]").waitFor({timeout:40000});
        await page.getByRole("button",{name:"暂停",exact:true}).waitFor({timeout:40000});
        await page.evaluate(()=>document.fonts.ready);
        const audit = async () => {
            assert.equal(await header.getByRole("button",{name:"精修画布",exact:true,includeHidden:true}).count(),0,"the command bar has no duplicate canvas opener");
            assert.equal(await page.locator('[data-studio-episode-header]').getByRole("button",{name:"在画布中打开本集",exact:true}).count(),1,"retain the exact episode canvas action");
            const geometry=await header.evaluate(el=>{
                const rect=n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};
                const visible=n=>Boolean(n.getBoundingClientRect().width)&&getComputedStyle(n).visibility!=="hidden";
                const controls=[...el.querySelectorAll('button,select')].filter(visible);
                const issues=controls.flatMap(n=>{
                    const r=rect(n);const name=n.getAttribute('aria-label')||n.textContent.trim();
                    const hit=n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                    return !hit||r.x<0||r.right>innerWidth+1||n.scrollHeight>n.clientHeight+2?[{name,r,hit,scrollHeight:n.scrollHeight,clientHeight:n.clientHeight}]:[];
                });
                const switcher=rect(document.querySelector('[data-testid="workspace-view-switcher"]'));
                const actionRects=[...el.querySelectorAll('.studio-action-controls button')].filter(visible).map(rect);
                const mainNavRects=[...el.querySelectorAll('.studio-nav-controls button')].filter(visible).map(rect);
                return {issues,header:rect(el),switcher,actionRects,mainNavRects};
            });
            assert.deepEqual(geometry.issues,[],width+" clipped or covered control");
            assert.ok(Math.abs(geometry.switcher.x+geometry.switcher.width/2-width/2)<=1);
            assert.ok(Math.abs(geometry.switcher.y-geometry.header.y-5)<=1);
            if(width>=1440){
                assert.ok(geometry.header.height<=50,width+" desktop header should be one compact line "+JSON.stringify(geometry));
                for(const r of [...geometry.actionRects,...geometry.mainNavRects]) assert.ok(Math.abs(r.y+r.height/2-(geometry.header.y+geometry.header.height/2))<=1,width+" action or tab wrapped");
                const navNames=await page.locator('[data-workspace-header] nav[aria-label] a span:visible').allTextContents();
                for(const name of ["项目","短剧制作","自由画布","资源库","工作流","技能","学习规则"])assert.ok(navNames.includes(name),name+" main nav label hidden");
            }else if(width>=768){
                assert.ok(geometry.header.height<=84,width+" tablet header should have at most two compact rows");
                assert.equal(new Set(geometry.actionRects.map(r=>r.y)).size,1,width+" action row fragmented");
            }
            return geometry;
        };
        const initial=await audit();
        console.log("HEADER",width,height,"height",initial.header.height,"actions",initial.actionRects.map(r=>r.y));
        if(process.env.STUDIO_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOT_DIR,'header-'+width+'.png')});
        if(width===1600 || width===1440 || width===390){
            await press(header.getByRole("button",{name:"暂停",exact:true}));
            await header.getByRole("button",{name:"继续制作",exact:true}).waitFor();
            await page.locator('[data-studio-capsule="paused"]').waitFor();
            const pausedLayout=await audit();
            assert.deepEqual(pausedLayout.switcher,initial.switcher,"switch position changes neither with pause nor resume");
            await press(header.getByRole("button",{name:"继续制作",exact:true}));
            await header.getByRole("button",{name:"暂停",exact:true}).waitFor();
            await page.locator('[data-studio-capsule="queued"]').waitFor();
            await audit();
            assert.deepEqual(writes,["/drama/demo/pipeline/pause","/drama/demo/pipeline/resume"]);
        }
        await press(header.locator("[data-studio-release-all]"));
        const confirm=page.getByRole("dialog").filter({hasText:/开始生成视频/});
        await confirm.getByRole("button",{name:"再看看"}).waitFor();
        await press(confirm.getByRole("button",{name:"再看看"}));await confirm.waitFor({state:"hidden"});
        assert.ok(!writes.some(p=>p.endsWith("/pipeline/start")),"opening and dismissing generation never submits media");
        if(width===1600){
            // File projects remain reachable without consuming the compact title row.
            await press(header.locator("[data-studio-more-actions]"));
            await page.getByRole("menuitem",{name:"打开工程",exact:true}).waitFor();
            await page.keyboard.press("Escape");
            awaiting=true;await goto("B");
            await page.locator("[data-studio-capsule=ready]").waitFor();
            await audit();
        }
        if(phone){
            const disclosure=header.getByRole("button",{name:"操作",exact:true});
            await press(disclosure);assert.equal(await disclosure.getAttribute("aria-expanded"),"false");
            assert.equal(await header.locator("[data-studio-release-all]").isVisible(),false);
            await press(disclosure);assert.equal(await disclosure.getAttribute("aria-expanded"),"true");
            await audit();
        }
        assert.deepEqual(errors,[]);
        await ctx.close();
    }
}finally{await browser?.close();if(productionBuild)await new Promise(resolve=>vite.httpServer.close(resolve));else await vite.close();await rm(cacheDir,{recursive:true,force:true});}

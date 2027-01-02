import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { chromium } from "playwright";
const vite = createRequire(new URL("../web/package.json",import.meta.url));
import { initFolderProject } from "@basketikun/canvas-agent/drama/folder-project";

const webRoot=path.resolve(import.meta.dirname,"../web");
const viteModule=process.env.CANVAS_TEST_WEB?null:await import(vite.resolve("vite"));
// CI already builds the exact current bundle. Avoid cold Vite optimization
// triggering in-page module reloads that can split React instances.
const built=fs.existsSync(path.join(webRoot,"dist","index.html"));
const preview=(!process.env.CANVAS_TEST_WEB&&built)?await viteModule!.preview({root:webRoot,preview:{host:"127.0.0.1",port:0}}):null;
const dev=(!process.env.CANVAS_TEST_WEB&&!built)?await viteModule!.createServer({
    root:webRoot,server:{host:"127.0.0.1",port:0,hmr:false},
}):null;
if(dev)await dev.listen();
const web=process.env.CANVAS_TEST_WEB||"http://127.0.0.1:"+(((preview?.httpServer??dev!.httpServer)!.address()) as {port:number}).port;
const require = createRequire(new URL("../backend/package.json",import.meta.url));
const express=require("express");
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-canvas-browser-"));
process.env.INFINITE_CANVAS_DATA_DIR=path.join(temp,"backend-data");
process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(temp,"backend-media");
const root=path.join(temp,"show");
const {registerFolderProjectRoutes}=await import("../backend/src/server/folder-project-routes.js");
initFolderProject(root,{id:"show",title:"Folder canvas fixture"});
const put=(file:string,content:unknown)=>{const p=path.join(root,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof content==="string"?content:JSON.stringify(content,null,2)+"\n");};
put("project.json",{formatVersion:1,id:"show",title:"Folder canvas fixture",episodes:["ep"]});
for(const id of ["room","other"]){put("assets/scenes/"+id+"/asset.json",{id,kind:"scene",name:id,defaultLook:"main",looks:{main:{main:"ref.png"}}});fs.writeFileSync(path.join(root,"assets/scenes",id,"ref.png"),await require("sharp")({create:{width:16,height:16,channels:3,background:id==="room"?"#315678":"#713456"}}).png().toBuffer());}
put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
put("episodes/ep/script.md","original");
put("episodes/ep/scenes/sc.json",{id:"sc",shots:[{id:"s1",duration:4,visual:"original shot",characters:[],scene:{assetId:"room"}},{id:"s2",duration:4,characters:[],scene:{assetId:"room"}}],clips:[{id:"c1",shotIds:["s1"]},{id:"c2",shotIds:["s2"]}]});
put("episodes/ep/prompts/c1.md","Original prompt <Picture 1>");
put("episodes/ep/prompts/c2.md","Second <Picture 1>");
fs.mkdirSync(path.join(root,"media/videos"),{recursive:true});
fs.writeFileSync(path.join(root,"media/videos/selected.webm"),Buffer.from(fs.readFileSync(new URL("../web/tests/folder-project-review.webm.base64",import.meta.url),"utf8"),"base64"));
put("episodes/ep/selections.json",process.env.STUDIO_GENERATION_ONLY?{}:{c1:{file:"media/videos/selected.webm"}});
const refine=!!process.env.STUDIO_REFINEMENT_ONLY;
if(refine){
 const sharp=require("sharp");
 put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"Hero",defaultLook:"main",looks:{main:{portrait:"base.png"}}});
 fs.writeFileSync(path.join(root,"assets/characters/hero/base.png"),await sharp({create:{width:64,height:64,channels:3,background:"#398351"}}).png().toBuffer());
}
const app=express();
app.use((req:any,res:any,next:any)=>{res.setHeader("Access-Control-Allow-Origin",new URL(web).origin);res.setHeader("Access-Control-Allow-Headers","*");res.setHeader("Access-Control-Allow-Methods","GET,POST,PUT,PATCH,DELETE,OPTIONS");if(req.method==="OPTIONS")res.sendStatus(204);else next();});
const [{BackendDatabase},{createStores},{FolderProductionOrchestrator},{folderClipInput,folderExecutionHash},{folderSelectionVersion}]=await Promise.all([
 import("../backend/src/db.js"),import("../backend/src/stores/index.js"),import("../backend/src/server/folder-orchestrator.js"),import("@basketikun/canvas-agent/drama/folder-execution"),import("@basketikun/canvas-agent/drama/folder-transactions")]);
const db=new BackendDatabase(path.join(temp,"production.sqlite"));
const stores=createStores(db);
const execution=refine?new (await import("../backend/src/server/folder-execution-service.js")).FolderExecutionService(stores,{
 start:async()=>{throw Error("Refinement fixture must never admit generation");}
} as never):undefined;
if(refine)stores.settings.set("ai.config",{channels:[{id:"fixture",kind:"api",apiFormat:"openai",baseUrl:"http://127.0.0.1:1",models:[{name:"video",capability:"video"},{name:"alternate",capability:"video"}]}]});
const orchestrator=new FolderProductionOrchestrator(createStores(db),{
 scope:(p:any)=>folderExecutionHash([p.root,p.project.id]),history:()=>({attempts:[],takes:[]}),
 previewFrozen:async(p:any,target:any)=>({input:{clip:folderClipInput(p,target.episodeId,target.clipId),workflowRevision:"v1:"+"a".repeat(64),routeHash:"b".repeat(64)},selectionVersion:folderSelectionVersion(p,target.episodeId,target.clipId)}),
 verifySelectedForProduction:()=>{throw Error("Fixture unverified selection");},
 run:()=>{throw Error("Browser fixture must not submit media");}
} as never);
const submitted:any[]=[];
const proof={inputHash:"h",selectionVersion:"v",input:{engineModel:"fixture-fixed",workflowRevision:"fixed",clip:{seconds:4,references:[],warnings:[],compiledPrompt:"fixture"}}};
app.use(express.json({limit:"4mb"}));
if(process.env.STUDIO_GENERATION_ONLY){
app.post("/folder-projects/:sessionId/preview",(_req:any,res:any)=>res.json(proof));
app.post("/folder-projects/:sessionId/run",(req:any,res:any)=>{submitted.push(req.body);res.json({attempt:{taskId:"fixture"},status:"queued"});});
app.post("/folder-projects/:sessionId/batch-preview",(req:any,res:any)=>{
 const rows=req.body.clipIds.map((clipId:string)=>({episodeId:req.body.episodeId,clipId}));
 res.json({rows,plan:{projectId:"show",planId:"batch",requests:rows.map((r:any)=>({...r,model:req.body.model,expectedHash:"h",attemptId:r.clipId}))}});
});
app.post("/folder-projects/:sessionId/batch-run",(req:any,res:any)=>{
 submitted.push(req.body);res.json({rows:req.body.requests.map((r:any)=>({...r,result:{attempt:{taskId:r.clipId},status:"queued"}}))});
});
}
const {VideoConcatBackend}=await import("../backend/src/engine-contract/video-concat.js");
const concat=new VideoConcatBackend(stores.tasks,undefined,undefined,stores.media);
registerFolderProjectRoutes(app,{token:"test"},execution,undefined,undefined,orchestrator,stores,concat);
if(refine){
 const {BackendEventBus}=await import("../backend/src/events.js"),events=new BackendEventBus();
 const {createLogger}=await import("../backend/src/logger.js");
 (await import("../backend/src/server/canvas-project-http-routes.js")).registerCanvasProjectHttpRoutes(app,{stores,db,events,logger:createLogger("fixture"),getSelectionRealtime:()=>undefined});
 (await import("../backend/src/server/media-file-http-routes.js")).registerMediaFileHttpRoutes(app,{stores,events});
 (await import("../backend/src/server/draft-session-http-routes.js")).registerDraftSessionHttpRoutes(app);
}
const forbidden:string[]=[];
app.get("/folder-projects/:sessionId/models",(_req:any,res:any)=>res.json({models:[{id:"fixture-fixed",name:"Fixture model"}]}));
app.get("/folder-projects/:sessionId/history",(_req:any,res:any)=>res.json({attempts:[],takes:[],selectionHash:"a".repeat(64)}));
app.all(/.*/,(req:any,res:any)=>{if(req.method!=="GET"&&!req.path.startsWith("/canvas/draft-sessions"))forbidden.push(req.method+" "+req.path);res.json({ok:true,projects:[],folders:[],tasks:[],episodes:[],skills:[],models:[]});});
const server=app.listen(0,"127.0.0.1");await once(server,"listening");
const endpoint="http://127.0.0.1:"+server.address().port;
const browser=await chromium.launch({headless:true,...(process.env.CANVAS_TEST_CHROMIUM?{executablePath:process.env.CANVAS_TEST_CHROMIUM}:{})});
try{
 const page=await browser.newPage({viewport:{width:1600,height:900}});
 page.on("pageerror",e=>console.log("PAGE",e.message));
 await page.addInitScript(({endpoint})=>{localStorage.setItem("backend-url",endpoint);localStorage.setItem("backend-token","test");}, {endpoint});
 if(refine){
    const {checkRefinement}=await import("./check-folder-refinement.mts");
    await checkRefinement(page,web,root,db);
    const {checkClipRefinement}=await import("./check-folder-refinement.mts");
    await checkClipRefinement(page,web,root,stores);
 }else{
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(root)+"&episodeId=ep&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.getByRole("button",{name:"在画布中打开本集"}).waitFor({timeout:90000});
 if(process.env.STUDIO_GENERATION_ONLY){
 page.setDefaultTimeout(12000);
 const pickModel=async(panel:import("playwright").Locator)=>{
   await panel.getByRole("combobox").last().click();
   await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").filter({hasText:"Fixture model"}).waitFor();await panel.getByRole("combobox").last().press("Enter");
   await panel.getByRole("button",{name:"核对实际输入"}).click();
 };
 await page.getByTitle("提交本段视频生成",{exact:true}).first().click();
 const single=page.getByTestId("folder-execution");
 await pickModel(single);
 const confirm=page.getByRole("dialog",{name:"核对与生成当前段"});
 await confirm.getByRole("button",{name:"生成此段"}).click();
 await confirm.waitFor({state:"hidden"});
 assert.equal(submitted[0].clipId,"c1");assert.equal(submitted[0].episodeId,"ep");assert.equal(submitted[0].model,"fixture-fixed");assert.ok(submitted[0].attemptId);assert.equal(submitted[0].expectedHash,"h");
 await page.locator(".ant-modal-close:visible").first().click();
 await single.waitFor({state:"hidden"});
 await page.locator("[data-studio-segment-select-all]").click();
 await page.locator("[data-studio-segment-batch-generate]").click();
 const batch=page.getByRole("dialog",{name:"批量生成"});
 await pickModel(batch);
 await batch.getByRole("button",{name:/提交已核对段落.*2/}).click();
 await batch.getByText("queued").first().waitFor();
 assert.deepEqual(submitted[1].requests.map((r:any)=>r.clipId),["c1","c2"]);
 await batch.locator(".ant-modal-close").click();await batch.waitFor({state:"hidden"});
 console.log("Studio single and batch mock receipts OK");
 } else {
 // Formal director rules are editable in the existing Studio; save on
 // the folder source only, then verify the audit with the same live routes.
 const initialPrompt=fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8");
 const initialSelection=fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8");
 await page.getByRole("button",{name:"设置",exact:true}).click();
 const defaults=page.locator("[data-folder-production-settings]");await defaults.waitFor();
 await defaults.getByRole("combobox",{name:"默认视频模型"}).click();
 await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").filter({hasText:"Fixture model"}).click();
 await defaults.getByLabel("默认视频尺寸").fill("864x480");
 await defaults.getByRole("button",{name:"保存设置"}).click();
 await page.getByText("剧目视频默认设置已保存").waitFor();
 const written=JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8"));
 assert.equal(written.videoModel,"fixture-fixed");assert.equal(written.videoSize,"864x480");
 await page.reload();await defaults.waitFor();
 assert.equal(await defaults.getByLabel("默认视频尺寸").inputValue(),"864x480");
 await defaults.getByText("Fixture model",{exact:true}).waitFor();
 const directorRules=page.locator("[data-studio-directing-rules]");await directorRules.waitFor();
 await directorRules.getByLabel("镜头节奏").selectOption("standard");
 await directorRules.getByRole("button",{name:"保存正式规则"}).click();
 await directorRules.getByText(/正式规则已保存/).waitFor();
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8")).directingRules.pacing,"standard");
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8"),initialPrompt);
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),initialSelection);
 const ruleOpened=await (await fetch(endpoint+"/folder-projects/open?token=test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({directory:root})})).json();
 const audit=await (await fetch(endpoint+"/folder-projects/"+ruleOpened.sessionId+"/storyboard-audit?token=test&episodeId=ep")).json();
 assert.equal(audit.effective.rules.pacing,"standard");assert.equal(audit.metrics.averageShotSeconds,4);assert.equal(audit.mediaSubmitted,false);
 await page.getByRole("button",{name:"制作",exact:true}).click();
 // Explicit file-authoring entries produce scoped instructions, never
 // an old DB task or an automatic model request.
 const authorDialog=page.getByRole("dialog").filter({has:page.locator("[data-folder-authoring-task]")});
 const taskText=()=>authorDialog.getByRole("textbox",{name:"正式创作任务"}).inputValue();
 const closeTask=async()=>{await authorDialog.getByRole("button",{name:"关闭",exact:true}).click();await authorDialog.waitFor({state:"hidden"});};
 await page.locator('[data-studio-workspace="story"]').click();
 await page.getByRole("button",{name:"交给当前 Agent 改编",exact:true}).first().click();
 await authorDialog.waitFor();assert.match(await taskText(),/"episodeId":"ep"/);assert.match(await taskText(),/不提交生成/);
 await closeTask();
 await page.locator('[data-studio-workspace="shots"]').click();
 // Folder archive must filter the same list without changing the
 // selected media or entering the old database canvas route.
 const archiveButton=page.getByRole("button",{name:"归档第 1 段",exact:true});
 await archiveButton.click();
 await page.locator("[data-studio-segment-filter-archived]").click();
 await page.getByRole("button",{name:"取消归档第 1 段",exact:true}).click();
 await page.locator("[data-studio-segment-filter-archived]").click();
 await archiveButton.waitFor();
 const archivedScene=JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8"));
 assert.equal(archivedScene.clips[0].archived,false);
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),initialSelection);
 await page.getByRole("button",{name:"锁定第 1 段输入",exact:true}).click();
 await page.getByRole("button",{name:"解锁第 1 段输入",exact:true}).waitFor();
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).clips[0].inputLocked,true);
 await page.getByRole("button",{name:"解锁第 1 段输入",exact:true}).click();
 await page.getByRole("button",{name:"锁定第 1 段输入",exact:true}).waitFor();
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).clips[0].inputLocked,false);
 await page.getByRole("button",{name:"第 1 集更多操作"}).click();
 await page.getByText("归档本集（视为已完成）",{exact:true}).click();
 await page.locator("[data-studio-segment-generate]").first().waitFor();
 await page.waitForFunction(()=>Array.from(document.querySelectorAll<HTMLButtonElement>("[data-studio-segment-generate]")).every(b=>b.disabled));
 assert.ok(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).archivedAt);
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),initialSelection);
 await page.getByRole("button",{name:"第 1 集更多操作"}).click();
 await page.getByText("取消归档（恢复制作）",{exact:true}).click();
 await page.waitForFunction(()=>Array.from(document.querySelectorAll<HTMLButtonElement>("[data-studio-segment-generate]")).some(b=>!b.disabled));
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).archivedAt,undefined);
 await page.locator("[data-studio-seg-checkbox]").first().check();
 await page.locator("[data-studio-segment-select-all]").click();
 assert.equal(await page.locator("[data-studio-seg-checkbox]:checked").count(),2);
 await page.locator("[data-studio-segment-batch-rewrite]").click();
 await authorDialog.waitFor();assert.match(await taskText(),/"clipIds":\["c1","c2"\]/);await closeTask();
 // Export through the original Asset Pack menu; the browser gets the
 // existing MMX pack format with exact project Pictures, not a DB mirror.
 await page.getByRole("button",{name:"资产包",exact:true}).click();
 await page.getByText("一键打包全部资产",{exact:true}).click();
 const assetPack=page.getByRole("dialog",{name:"一键打包全部资产"});
 await assetPack.waitFor();
 const downloadPromise=page.waitForEvent("download");
 await assetPack.getByRole("button",{name:"确认打包",exact:true}).click();
 const packDownload=await downloadPromise;
 assert.match(packDownload.suggestedFilename(),/\.mmxpack\.zip$/);
 const packFile=await packDownload.path();assert.ok(packFile);
 const {unzipSync,strFromU8}=require("fflate");
 const packed=unzipSync(fs.readFileSync(packFile));
 const timeline=JSON.parse(strFromU8(packed["timeline.json"]));
 assert.deepEqual(timeline.segments.map((s:any)=>s.id),["c1","c2"]);
 assert.equal(timeline.segments[0].prompt,initialPrompt);
 assert.deepEqual(Buffer.from(packed["asset_groups/01/Picture1.png"]),fs.readFileSync(path.join(root,"assets/scenes/room/ref.png")));
 await assetPack.waitFor({state:"hidden"});
 // The same existing import menu is used in a fresh independent project.
 // Keep its file scope separate from all original canvas assertions.
 const importedRoot=path.join(path.dirname(root),"pack-import-project");
 const {initFolderProject}=await import("@basketikun/canvas-agent/drama/folder-project");
 initFolderProject(importedRoot,{id:"pack-import",title:"Pack import fixture"});
 const {createFolderEpisode}=await import("@basketikun/canvas-agent/drama/folder-transactions");
 const {hashFolderFile}=await import("@basketikun/canvas-agent/drama/folder-project");
 createFolderEpisode(importedRoot,"pack-import",{episodeId:"empty",title:"Import empty episode",expectedManifestHash:hashFolderFile(importedRoot,"project.json"),sourceText:"Original source retained",sourceFormat:"script"});
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(importedRoot)+"&episodeId=empty&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.getByRole("heading",{name:"Import empty episode",exact:true}).waitFor({timeout:30000});
 await page.getByRole("button",{name:"资产包",exact:true}).click();
 const picker=page.waitForEvent("filechooser");
 await page.getByText("导入资产包",{exact:true}).click();
 await (await picker).setFiles({name:packDownload.suggestedFilename(),mimeType:"application/zip",buffer:fs.readFileSync(packFile)});
 const importDialog=page.getByRole("dialog",{name:"导入资产包",exact:true});
 await importDialog.waitFor();
 const importResponse=page.waitForResponse(r=>r.url().includes("/director-pack-import")&&r.request().method()==="POST");
 await importDialog.getByRole("button",{name:"确认导入",exact:true}).click();
 const importedResponse=await importResponse;
 const importReceipt=await importedResponse.json();
 assert.equal(importedResponse.status(),200,JSON.stringify({error:importReceipt.error,issues:importReceipt.issues}));
 await importDialog.waitFor({state:"hidden",timeout:30000});
 await page.locator("[data-studio-segment-generate]").first().waitFor();
 const importedEpisode=JSON.parse(fs.readFileSync(path.join(importedRoot,"episodes/empty/episode.json"),"utf8"));
 assert.equal(importedEpisode.sourceText,"Original source retained");
 const importedClips=importedEpisode.scenes.flatMap((sceneId:string)=>JSON.parse(fs.readFileSync(path.join(importedRoot,"episodes/empty/scenes",sceneId+".json"),"utf8")).clips);
 assert.equal(importedClips.length,2);
 assert.equal(fs.readFileSync(path.join(importedRoot,"episodes/empty/prompts",importedClips[0].id+".md"),"utf8"),initialPrompt);
 assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(importedRoot,"episodes/empty/selections.json"),"utf8"))).length,0);
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),initialSelection);
 console.log("Studio director pack import: independent local source, exact prompt, empty selections passed");
 const splitRoot=path.join(path.dirname(root),"split-project");
 initFolderProject(splitRoot,{id:"split-show",title:"Split fixture"});
 createFolderEpisode(splitRoot,"split-show",{episodeId:"split-ep",title:"Split original",expectedManifestHash:hashFolderFile(splitRoot,"project.json"),sourceText:"甲进门。乙离开。丙经过。",sourceFormat:"script"});
 const splitPut=(file:string,v:unknown)=>fs.writeFileSync(path.join(splitRoot,file),typeof v==="string"?v:JSON.stringify(v,null,2)+"\n");
 const splitEp="episodes/split-ep";
 splitPut(splitEp+"/episode.json",{id:"split-ep",title:"Split original",sourceText:"甲进门。乙离开。丙经过。",sourceFormat:"script",scenes:["scene1","scene2","scene3"]});
 splitPut(splitEp+"/script.md","甲进门。乙离开。丙经过。");
 for(const [i,quote] of ["甲进门。","乙离开。","丙经过。"].entries()){
    const n=i+1;
    splitPut(splitEp+"/scenes/scene"+n+".json",{id:"scene"+n,shots:[{id:"shot"+n,duration:4,characters:[],sourceQuote:quote}],clips:[{id:"clip"+n,shotIds:["shot"+n]}]});
    splitPut(splitEp+"/prompts/clip"+n+".md","Prompt "+n);
 }
 fs.copyFileSync(path.join(root,"media/videos/selected.webm"),path.join(splitRoot,"media/videos/selected.webm"));
 splitPut(splitEp+"/selections.json",{clip2:{file:"media/videos/selected.webm"}});
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(splitRoot)+"&episodeId=split-ep&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.getByRole("heading",{name:"Split original",exact:true}).waitFor();
 await page.getByRole("button",{name:"第 1 集更多操作",exact:true}).click();
 await page.getByText("拆分本集",{exact:true}).click();
 const splitDialog=page.getByRole("dialog",{name:/拆分第 1 集/});
 await splitDialog.getByLabel("拆分切点").fill("1");
 const initialSplitManifest=fs.readFileSync(path.join(splitRoot,splitEp,"episode.json"),"utf8");
 const firstSplit=JSON.parse(initialSplitManifest);
 // Change the same session while the modal is still open. Both old and new
 // identity cuts would be valid, so backend's old stable ID alone is unsafe.
 splitPut(splitEp+"/episode.json",{...firstSplit,scenes:["scene2","scene1","scene3"],sourceText:"乙离开。甲进门。丙经过。"});
 splitPut(splitEp+"/script.md","乙离开。甲进门。丙经过。");
 await splitDialog.getByText("正式剧情段顺序已变化，请核对当前切点",{exact:true}).waitFor({timeout:20000});
 assert.equal(await splitDialog.getByLabel("拆分切点").inputValue(),"1");
 assert.equal(await splitDialog.getByRole("button",{name:"预览拆分",exact:true}).isEnabled(),false);
 assert.match(await splitDialog.locator("[data-studio-episode-split-boundaries]").innerText(),/第 1 段（场1 · 乙离开。） 与 第 2 段（场2 · 甲进门。）/);
 await splitDialog.getByRole("button",{name:"使用当前段顺序",exact:true}).click();
 const previewSplit=splitDialog.locator('button[aria-label="预览拆分"]:not(.ant-btn-loading):not([disabled])');
 const recheck=page.waitForResponse(r=>r.url().includes("/episodes/split-preview")&&r.request().method()==="POST");
 await previewSplit.click();
 const reviewResponse=await recheck;
 assert.equal(reviewResponse.status(),200);
 assert.deepEqual((await reviewResponse.json()).groups[0].targetIds,["clip2"]);
 assert.deepEqual(reviewResponse.request().postDataJSON().expectedTargetOrder,["clip2","clip1","clip3"]);
 await splitDialog.locator("[data-studio-episode-split-review]").waitFor();
 // A fresh formal edit invalidates even an already displayed preview.
 splitPut(splitEp+"/episode.json",initialSplitManifest);
 splitPut(splitEp+"/script.md","甲进门。乙离开。丙经过。");
 await splitDialog.getByText("正式剧情段顺序已变化，请核对当前切点",{exact:true}).waitFor({timeout:20000});
 assert.equal(await splitDialog.locator("[data-studio-episode-split-review]").count(),0);
 await splitDialog.getByRole("button",{name:"使用当前段顺序",exact:true}).click();
 const secondReview=page.waitForResponse(r=>r.url().includes("/episodes/split-preview")&&r.request().method()==="POST");
 await previewSplit.click();
 const secondResponse=await secondReview;
 assert.equal(secondResponse.status(),200);
 assert.deepEqual(secondResponse.request().postDataJSON().expectedTargetOrder,["clip1","clip2","clip3"]);
 assert.deepEqual((await secondResponse.json()).groups[0].targetIds,["clip1"]);
 await splitDialog.locator("[data-studio-episode-split-review]").waitFor();
 assert.match(await splitDialog.locator("[data-studio-episode-split-boundary]").innerText(),/第 1 段（场1 · 甲进门。） 与 第 2 段（场2 · 乙离开。）/);
 // AntD renders the review before its loading button completes the
 // transition. A click during loading is deliberately ignored.
 const confirmSplit=splitDialog.locator('button[aria-label="确认拆分"]:not(.ant-btn-loading):not([disabled])');
 await confirmSplit.waitFor({state:"visible"});
 const responseSplit=page.waitForResponse(r=>r.url().includes("/episodes/split-apply")&&r.request().method()==="POST");
 await confirmSplit.click();
 const splitResponse=await responseSplit.catch(async error=>{throw Error("Split apply did not reach Backend: "+await splitDialog.innerText()+"; "+error.message);}),splitResult=await splitResponse.json();
 assert.equal(splitResponse.status(),200,JSON.stringify(splitResult.error));
 await splitDialog.waitFor({state:"hidden"});
 const splitIds=JSON.parse(fs.readFileSync(path.join(splitRoot,"project.json"),"utf8")).episodes;
 assert.equal(splitIds.length,2);assert.equal(splitIds[0],"split-ep");
 assert.equal(JSON.parse(fs.readFileSync(path.join(splitRoot,"episodes",splitIds[1],"selections.json"),"utf8")).clip2.file,"media/videos/selected.webm");
 assert.equal(fs.readFileSync(path.join(splitRoot,"episodes",splitIds[1],"prompts/clip2.md"),"utf8"),"Prompt 2");
 console.log("Studio file episode split: original id, independent source and existing video preserved");
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(root)+"&episodeId=ep&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.getByRole("button",{name:"项目资产",exact:true}).click();
 await page.locator("[data-folder-extract-assets]").click();
 await authorDialog.waitFor();assert.match(await taskText(),/不生成图片/);await closeTask();
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8"),initialPrompt);
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),initialSelection);
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));
 await page.getByRole("button",{name:"制作",exact:true}).click();
 await page.getByRole("button",{name:"在画布中打开本集"}).waitFor();
 await page.getByRole("button",{name:"在画布中打开本集"}).click();
 const canvas=page.getByTestId("folder-canvas-view");
 await canvas.waitFor({timeout:20000});
 await page.locator('[data-testid="folder-canvas-view"][data-drafts-ready="true"]').waitFor();
 assert.equal(await canvas.locator(`[data-node-id^='["clip"']`).count(),2);
 assert.equal(await canvas.locator(`[data-node-id^='["asset"']`).count(),2);
 assert.equal(await canvas.locator("[data-connection-id]").count(),2);
 const target=canvas.locator(`[data-node-id^='["clip"']`).first();
 await target.click({position:{x:12,y:12}});
 await page.getByRole("textbox",{name:"视频提示词"}).fill("Edited prompt <Picture 1>");
 await canvas.getByRole("button",{name:/保\s*存/}).click();

 for(let i=0;i<30&&fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8")!=="Edited prompt <Picture 1>";i++)await new Promise(r=>setTimeout(r,100));
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8"),"Edited prompt <Picture 1>");
 await canvas.getByRole("button",{name:/保\s*存/}).waitFor({state:"detached"});
 const node=canvas.locator(`[data-node-id^='["asset","room"']`), rect=await node.boundingBox();
 assert.ok(rect);
 await page.mouse.move(rect.x+25,rect.y+10);await page.mouse.down();await page.mouse.move(rect.x+80,rect.y+50,{steps:5});await page.mouse.up();
 for(let i=0;i<30&&!JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout;i++)await new Promise(r=>setTimeout(r,100));
 assert.ok(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout);
 const candidate=canvas.locator(`[data-node-id^='["asset","other"']`);
 await candidate.click({position:{x:12,y:12}});
 await canvas.locator("aside").getByRole("combobox").click();
 await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").filter({hasText:"#1"}).click();
 const dialog=page.getByRole("dialog",{name:"本场环境替换"});
 await dialog.waitFor();
 await dialog.getByRole("button",{name:"应用改绑"}).click();
 for(let i=0;i<30&&JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).shots[0].scene.assetId!=="other";i++)await new Promise(r=>setTimeout(r,100));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).shots.map(s=>s.scene.assetId),["other","room"]);
 await dialog.waitFor({state:"hidden"});

 await page.getByTestId("workspace-view-canvas").getAttribute("aria-pressed").then(v=>assert.equal(v,"true"));
 await page.getByTestId("workspace-view-production").click();
 await canvas.waitFor({state:"detached"});
 assert.equal(await page.getByTestId("workspace-view-production").getAttribute("aria-pressed"),"true");
 assert.ok(page.url().includes("source=folder"));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8")),{c1:{file:"media/videos/selected.webm"}});
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));

 await page.getByRole("button",{name:"在画布中打开本集"}).click();
 await canvas.waitFor();
 await page.locator('[data-testid="folder-canvas-view"][data-drafts-ready="true"]').waitFor();
 const positions=JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout.positions;
 const reopenedRoom=canvas.locator(`[data-node-id^='["asset","room"']`);
 const actual=await reopenedRoom.evaluate(el=>{const m=new DOMMatrix(getComputedStyle(el).transform);return {x:m.e,y:m.f};});
 const roomID=await reopenedRoom.getAttribute("data-node-id");
 assert.deepEqual(actual,positions[roomID!]);
 await target.click({position:{x:12,y:12}});
 assert.equal(await canvas.getByRole("textbox",{name:"视频提示词"}).inputValue(),"Edited prompt <Picture 1>");
 await canvas.getByRole("button",{name:/连续预览当前分段/}).click();
 const review=page.getByTestId("folder-continuous-review");
 await review.waitFor();
 assert.match(await review.getByTestId("folder-review-video").getAttribute("src")??"",/folder-projects.*selected\.webm/);
 await page.locator(".ant-modal-close").last().click();
 // Read a change made externally while the canvas remains open.
 put("episodes/ep/prompts/c2.md","External prompt <Picture 1>");
 await canvas.locator(`[data-node-id^='["clip"']`).nth(1).click({position:{x:12,y:12}});
 await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-testid="folder-canvas-view"] aside textarea')?.value==="External prompt <Picture 1>",null,{timeout:15000});
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));
 // A destroyed prompt prevents complete open; Studio must still expose a
 // recoverable missing file from the previously published exact checkpoint.
 await canvas.getByRole("button",{name:"返回制作台",exact:true}).click();await canvas.waitFor({state:"detached"});
 const baseline=await (await fetch(endpoint+"/folder-projects/open?token=test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({directory:root})})).json();
 assert.equal(baseline.ok,true);assert.ok(baseline.editCheckpointId);
 fs.unlinkSync(path.join(root,"episodes/ep/prompts/c2.md"));
 await page.reload({waitUntil:"domcontentloaded"});
 const recovery=page.getByTestId("folder-recovery");await recovery.waitFor({timeout:20000});
 await recovery.getByRole("button",{name:"查看恢复历史"}).click();
 const reviewHistory=page.getByRole("dialog",{name:"查看恢复历史"});await reviewHistory.waitFor();
 await reviewHistory.getByRole("combobox").click();
 await page.getByRole("option").first().click();
 await reviewHistory.getByText(/缺失 1\/2/).waitFor();
 await reviewHistory.getByRole("button",{name:"预览影响"}).click();
 await reviewHistory.getByRole("button",{name:"只恢复缺失文件 (1)"}).click();
 await reviewHistory.getByText("已恢复文件数 1").waitFor();
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c2.md"),"utf8"),"External prompt <Picture 1>");
 await reviewHistory.getByRole("button",{name:"重新打开"}).click();await recovery.waitFor({state:"detached"});
 await page.getByText("审片与交付",{exact:true}).first().click();
 const quality=page.getByTestId("folder-quality-review");await quality.waitFor({timeout:20000});
 const qualityCalls:string[]=[];page.on("request",r=>{if(r.url().includes("quality-review")||r.url().includes("dialogue-audit")||r.url().includes("director-prompt-audit"))qualityCalls.push(r.url());});
 await quality.getByRole("button",{name:"加载质量证据"}).click();
 await quality.getByText("文件摘要已核验",{exact:true}).waitFor();
 await quality.getByRole("button",{name:"预览与记录"}).first().click();
 const qualityDialog=page.getByRole("dialog",{name:"预览与记录"});await qualityDialog.waitFor();
 await qualityDialog.locator("video").waitFor();
 await qualityDialog.getByRole("combobox").nth(1).click();
 await page.getByRole("option",{name:"已实际观察 · 可用"}).click();
 await qualityDialog.getByPlaceholder("审片备注（可选）").fill("fixture manual observation");
 await qualityDialog.getByRole("button",{name:"保存审片记录"}).click();await qualityDialog.waitFor({state:"hidden"});
 await quality.getByText("fixture manual observation").waitFor();
 assert.ok(qualityCalls.some(u=>u.includes("/folder-projects/")&&u.includes("quality-review")));
 assert.equal(qualityCalls.filter(u=>u.includes("/drama/episodes/")).length,0);
 // MP4 is optional. Missing clips block explicit composition while continuous
 // preview and quality review remain available.
 const finalPanel=page.getByTestId("folder-final-panel");
 await finalPanel.getByRole("button",{name:"按需合成 MP4",exact:true}).click();
 const finalDialog=page.getByRole("dialog",{name:"按需合成 MP4"});
 await finalDialog.waitFor();assert.equal(await finalDialog.getByRole("button",{name:"按需合成 MP4",exact:true}).isEnabled(),false);
 await finalDialog.getByRole("button",{name:/^取\s*消$/}).click();await finalDialog.waitFor({state:"hidden"});
 // Complete the isolated selection list with the existing synthetic media.
 // No model call, no production worker.
 const sourceSelection=JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"));
 put("episodes/ep/selections.json",{...sourceSelection,c2:{...sourceSelection.c1}});
 const fileBeforeExport=fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8");
 await page.reload();await finalPanel.waitFor({timeout:30000});
 await finalPanel.getByRole("button",{name:"按需合成 MP4",exact:true}).click();
 await finalDialog.waitFor();await finalDialog.getByRole("checkbox",{name:/已核对历史选片/}).check();
 await finalDialog.getByRole("button",{name:"按需合成 MP4",exact:true}).click();
 await finalPanel.getByRole("button",{name:"下载 MP4",exact:true}).waitFor({timeout:30000});
 const exports=fs.readdirSync(path.join(root,"exports"));
 assert.equal(exports.filter(f=>f.endsWith(".mp4")).length,1);assert.equal(exports.filter(f=>f.endsWith(".json")).length,1);
 await page.reload();await finalPanel.getByRole("button",{name:"下载 MP4",exact:true}).waitFor({timeout:30000});
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),fileBeforeExport);
 assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
 assert.equal(stores.tasks.list({kind:"canvas-video"}).length,0);
 put("episodes/ep/selections.json",sourceSelection);
 console.log("Studio optional MP4 export: missing-clip guard, real FFmpeg, portable archive and reload recovery passed");

 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));
 }
 // Real local route + SQLite plan, without starting the worker or engine.
 const productionPanel=page.getByTestId("folder-production-panel");
 await page.locator("[data-studio-release-all]").click();
 const prodDialog=page.getByRole("dialog",{name:"后台生产"});await prodDialog.waitFor();
 await prodDialog.getByText("Episode",{exact:true}).waitFor();
 await prodDialog.getByRole("combobox").nth(1).click();
 await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").filter({hasText:"Fixture model"}).click();
 await prodDialog.getByRole("button",{name:"核对实际输入"}).click();
 await prodDialog.getByRole("button",{name:"确认开始后台生产"}).click();
 await prodDialog.getByRole("button",{name:"暂停生产"}).waitFor();
 await prodDialog.getByRole("button",{name:"暂停生产"}).click();
 await prodDialog.getByRole("button",{name:"继续生产"}).waitFor();
 await prodDialog.getByRole("button",{name:"继续生产"}).click();
 await prodDialog.getByRole("button",{name:"暂停生产"}).waitFor();
 const status=await (await fetch(endpoint+"/folder-projects/production/status?token=test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({directory:root})})).json();
 assert.equal(status.runs.length,1);assert.equal(status.runs[0].rows.length,2);assert.ok(Number.isFinite(Date.parse(status.runs[0].createdAt)));
 await prodDialog.getByRole("button",{name:"关闭"}).click();await prodDialog.waitFor({state:"hidden"});
 await productionPanel.locator('[data-studio-queue-toggle]').click();
 await productionPanel.locator('[data-studio-queue-row]').first().waitFor();
 assert.equal(await productionPanel.locator('[data-studio-queue-row]').count(),2);
 assert.equal((await productionPanel.locator('[data-studio-queue-count="waiting"] b').innerText()).trim(),"2");
 assert.equal(await page.locator('[data-studio-queue-bar]').count(),1);
 const planId=status.runs[0].planId;
 // The original Inbox reads the same persistent queue, not the DB drama pipeline.
 assert.ok(db.updateFolderProductionTarget(planId,0,status.runs[0].rows[0].state,{state:"failed",reason:"fixture engine failure"}));
 await page.getByRole("button",{name:/待处理/}).first().click();
 const inbox=page.locator("[data-studio-inbox]");
 await inbox.getByText("fixture engine failure",{exact:true}).first().waitFor({timeout:15000});
 await productionPanel.locator('[data-studio-queue-row][data-studio-folder-queue-state="failed"]').first().click();
 const queueDetail=page.getByRole("dialog").filter({has:page.locator("[data-folder-queue-error]")});
 await queueDetail.locator("[data-folder-queue-error]").waitFor();
 assert.equal(await queueDetail.locator("[data-folder-queue-error]").innerText(),"fixture engine failure");
 await queueDetail.getByRole("button",{name:"关闭",exact:true}).click();
 await queueDetail.waitFor({state:"hidden"});

 await inbox.getByRole("button",{name:"查看本段视频与任务"}).first().click();
 await page.getByTestId("folder-execution").waitFor();
 await page.locator(".ant-modal-close:visible").first().click();
 await page.getByTestId("folder-execution").waitFor({state:"hidden"});
 fs.unlinkSync(path.join(root,"episodes/ep/prompts/c2.md"));
 const cancellation=await (await fetch(endpoint+"/folder-projects/production/control?token=test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({directory:root,planId,action:"cancel"})})).json();
 assert.equal(cancellation.state,"cancelled");assert.equal(cancellation.counts.cancelled,1);assert.equal(cancellation.counts.failed,1);
 put("episodes/ep/prompts/c2.md","External prompt <Picture 1>");
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));
 console.log(process.env.STUDIO_GENERATION_ONLY?"Whole episode production controls OK":"Folder canvas: Studio opening, prompt save, layout reload, scene replacement, file preview, external refresh, missing-prompt recovery and file quality review and durable production controls passed.");
 }
}catch(e){console.log(await browser.contexts()[0]?.pages()[0]?.locator("body").innerText());throw e;}finally{await browser.close();await dev?.close();await preview?.close();db.close();server.closeAllConnections();server.close();fs.rmSync(path.dirname(root),{recursive:true,force:true});}

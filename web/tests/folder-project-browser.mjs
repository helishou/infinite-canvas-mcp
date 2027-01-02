import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {build,createServer,preview} from "vite";
import {chromium} from "playwright";
import {initFolderProject} from "../../canvas-agent/dist/drama/folder-project.js";
const speechCheck=process.argv.includes("--speech");
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-browser-")),root=path.join(tmp,"show");
initFolderProject(root,{id:"browser-test",title:"文件工程实测"});
const put=(relative,value)=>{const f=path.join(root,relative);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");};
const base="episodes/ep",file=base+"/scenes/sc.json",prompt=base+"/prompts/c.md";
const scene={id:"sc",shots:[{id:"sa",duration:4,characters:[{assetId:"hero",presentation:"visible"}],visual:"原镜头A",dialogues:[{speaker:"主角",text:"你好"}],utterance_refs:[{utteranceId:"u1",textStart:0,textEnd:2,localStartFrame:0,localEndFrame:2}],subtitleUtterances:[{id:"u1",speakerName:"主角",text:"你好",start:{shotId:"sa",localFrame:0},end:{shotId:"sa",localFrame:2}}]},{id:"sb",duration:4,characters:[],visual:"原镜头B"}],clips:[{id:"c",shotIds:["sa","sb"]}]};
put("project.json",{formatVersion:1,id:"browser-test",title:"文件工程实测",episodes:["ep"]});
put("assets/characters/hero/asset.json",{id:"hero",kind:"character",name:"主角",defaultLook:"default",looks:{default:{portrait:"a.png"},night:{portrait:"b.png"}}});
fs.writeFileSync(path.join(root,"assets/characters/hero/a.png"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==","base64"));
fs.copyFileSync(path.join(root,"assets/characters/hero/a.png"),path.join(root,"assets/characters/hero/b.png"));
put(base+"/episode.json",{id:"ep",title:"第六集",scenes:["sc"],fps_num:24,fps_den:1});put(base+"/script.md","原文");put(file,scene);put(prompt,"{{character:hero.identity}} 原正文");put(base+"/selections.json",{});
if(speechCheck){
delete scene.shots[0].dialogues;delete scene.shots[0].subtitleUtterances;delete scene.shots[0].utterance_refs;
put(file,scene);put(prompt,"<!-- canvas:structured-prompt:v1 -->\n"+JSON.stringify({header:"{{character:hero.identity}}",shots:[{shotId:"sa",text:"Actor"},{shotId:"sb",text:"Reaction"}],footer:"Wind",crossShotDialogue:[{utteranceId:"u",speaker:"主角",sourceText:"你好",parts:[{shotId:"sa",text:"你"},{shotId:"sb",text:"好"}]}]}));put(base+"/selections.json",{});
}
const backend=spawn(process.execPath,["--import","tsx","--input-type=module","-e",`
import express from "express";
import {registerFolderProjectRoutes} from "./src/server/folder-project-routes.ts";
import {FolderExecutionService} from "./src/server/folder-execution-service.ts";
import {BackendDatabase} from "./src/db.ts";
import {createStores} from "./src/stores/index.ts";
import {CanvasVideoDispatcher} from "./src/canvas/video-dispatcher.ts";
import {CanvasGenerationService} from "./src/canvas/generation-service.ts";
import {BackendEventBus} from "./src/events.ts";
import {once} from "node:events";
const app=express();app.use(express.json());
app.use((req,res,next)=>{res.setHeader("Access-Control-Allow-Origin",req.headers.origin||"*");res.setHeader("Access-Control-Allow-Headers","Content-Type");res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");if(req.method==="OPTIONS")return res.sendStatus(204);next()});
const engine=express();engine.use(express.json({limit:"2mb"}));
const rev="v1:"+"a".repeat(64),mp4=Buffer.from(process.env.FOLDER_TEST_VIDEO,"base64");
let sent=0;let wire="",wireModel="";app.get("/fixture-wire",(_,res)=>res.json({wire,sent,wireModel}));
engine.get("/v1/models/:name",(req,res)=>res.json({id:req.params.name,capability:"video",workflow_revision:rev,execution_only:{allowed:true,textCalls:0},fields:[{id:"prompt",node:"1",input:"text",type:"text",isPrompt:true},{id:"image1",node:"2",input:"image",type:"image"},{id:"seconds",node:"3",input:"seconds",type:"number"}],image_input:{counts:[1],field_ids:["image1"]},media_inputs:{images:["image1"],videos:[],audios:[]}}));
engine.post("/v1/videos/pinned",(req,res)=>{sent++;wire=req.body.prompt;wireModel=req.body.model;res.status(202).json({id:"job-"+sent,workflow_revision:rev});});
engine.get("/v1/videos/:id",(req,res)=>res.json({id:req.params.id,status:"succeeded",progress:1,media:[{url:engineUrl+"/output.webm",mime_type:"video/webm",filename:"output.webm"}]}));
engine.get("/output.webm",(req,res)=>res.type("video/webm").send(mp4));
const eng=engine.listen(0,"127.0.0.1");await once(eng,"listening");const engineUrl="http://127.0.0.1:"+eng.address().port;
const db=new BackendDatabase(":memory:"),stores=createStores(db);
stores.settings.set("ai.config",{videoModel:"fixture::fixed",channels:[{id:"fixture",kind:"api",baseUrl:engineUrl,models:[{name:"fixed",capability:"video"},{name:"alternate",capability:"video"}]}]});
const dispatcher=new CanvasVideoDispatcher(stores,{},{}),generation=new CanvasGenerationService({},stores,new BackendEventBus(),undefined,dispatcher);
const makeFolderRoutes=()=>{const routes=express();registerFolderProjectRoutes(routes,{token:"fixture"},new FolderExecutionService(stores,generation,task=>dispatcher.reclaim(task.id)));return routes;};
let folderRoutes=makeFolderRoutes();
app.get("/fixture-expire",(_,res)=>{folderRoutes=makeFolderRoutes();res.json({ok:true});});
app.use((req,res,next)=>folderRoutes(req,res,next));
app.get("/fixture-count",(_,res)=>res.json({sent}));
const server=app.listen(0,"127.0.0.1",()=>console.log("PORT:"+server.address().port));
`],{cwd:path.resolve(import.meta.dirname,"../../backend"),env:{...process.env,INFINITE_CANVAS_DATA_DIR:tmp,INFINITE_CANVAS_MEDIA_DIR:path.join(tmp,"archive"),FOLDER_TEST_VIDEO:fs.readFileSync(path.join(import.meta.dirname,"folder-project-video.webm.base64"),"utf8")},stdio:["ignore","pipe","inherit"]});
let server,browser;
try{
    const port=await new Promise((resolve,reject)=>{backend.stdout.on("data",b=>{const m=String(b).match(/PORT:(\d+)/);if(m)resolve(m[1]);});backend.once("exit",code=>reject(Error("Backend exited "+code)));});
    const webRoot=path.resolve(import.meta.dirname,"..");
    if(speechCheck){
        // Use a compiled version of the actual Studio harness. Its dynamic
        // mount after draft lease acquisition previously caused Vite's cold
        // dependency discovery to reload the page during module fetch.
        const outDir=path.join(tmp,"studio-harness");
        await build({root:webRoot,build:{outDir,emptyOutDir:true,rollupOptions:{input:path.join(webRoot,"tests/studio-refresh.html")}}});
        server=await preview({root:webRoot,build:{outDir},preview:{port:0,host:"127.0.0.1"}});
    }else{
        server=await createServer({root:webRoot,server:{port:0,host:"127.0.0.1",hmr:false},optimizeDeps:{entries:["tests/folder-project.html"]}});
        await server.listen();
    }
    const origin="http://127.0.0.1:"+server.httpServer.address().port;
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
    const historyResponses=[];
    page.on("response",async response=>{
        if(!/\/folder-projects\/[^/]+\/history\?/.test(response.url()))return;
        const datum={status:response.status()};
        try{
            const body=await response.json();
            Object.assign(datum,{error:body.error,code:body.code,attempts:body.attempts?.map(a=>({status:a.status,pending:a.pending})),takes:body.takes?.length});
        }catch{}
        historyResponses.push(datum);
        if(historyResponses.length>10)historyResponses.shift();
    });
    page.on("pageerror",e=>errors.push(e.message));
    page.on("console",message=>{if(message.type()==="error"&&message.text().includes("Encountered two children with the same key"))errors.push(message.text());});
    await page.addInitScript(({url,root})=>{sessionStorage.setItem("backend-connection",JSON.stringify({url,token:"fixture"}));localStorage.setItem("folder-project:recent",root);},{url:"http://127.0.0.1:"+port,root});
    if(speechCheck){
    const url=origin+"/tests/studio-refresh.html?source=folder&dir="+encodeURIComponent(root);
    page.setDefaultTimeout(15000);
    try{
        await page.goto(url);await page.getByText("原镜头A",{exact:true}).first().waitFor();await page.getByText("分镜",{exact:true}).first().click();
        await page.getByRole("button",{name:"重命名本集",exact:true}).click();
        const titleEditor=page.getByRole("textbox",{name:"集标题",exact:true});
        await titleEditor.fill("第六集 · 文件工程重命名");
        await titleEditor.press("Enter");
        await page.getByRole("heading",{name:"第六集 · 文件工程重命名",exact:true}).waitFor();
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,base+"/episode.json"),"utf8")).title,"第六集 · 文件工程重命名");
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8")),{});
        await page.locator("[data-studio-open-segment-title]").first().click();
        const savedModel=page.locator("[data-studio-seg-model]");
        await savedModel.locator('option[value="fixture::alternate"]').waitFor({state:"attached"});
        await savedModel.selectOption("fixture::alternate");
        await page.waitForFunction(()=>document.querySelector("[data-studio-seg-model]")?.value==="fixture::alternate");
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")).clips[0].videoModel,"fixture::alternate");
        const resolution=page.getByRole("combobox",{name:"本段分辨率",exact:true});
        await resolution.selectOption("720p");
        await page.waitForFunction(()=>document.querySelector('[aria-label="本段分辨率"]')?.value==="720p");
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")).clips[0].videoSize,await resolution.locator('option[value="720p"]').textContent().then(s=>s.split(" · ")[1]));
        await resolution.selectOption("");
        await page.waitForFunction(()=>document.querySelector('[aria-label="本段分辨率"]')?.value==="");
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")).clips[0].videoSize,undefined);
        await page.getByText("视频提示词",{exact:true}).last().click();
        await page.locator("[data-clip-speech] summary").click();
        await page.locator("[data-clip-speech] button").first().click();
        await page.locator("[data-clip-speech] input[type=checkbox]").last().check();
        await page.getByText("写入提示词草稿",{exact:true}).click();
        await page.waitForFunction(()=>document.querySelector("[data-studio-seg-prompt-input]")?.textContent.includes("offscreen"));

        await page.getByText("只保存修改",{exact:true}).click();
        const until=Date.now()+5000;
        while(!fs.readFileSync(path.join(root,prompt),"utf8").includes("offscreen")&&Date.now()<until)
            await new Promise(resolve=>setTimeout(resolve,50));
        const stored=fs.readFileSync(path.join(root,prompt),"utf8");
        assert.match(stored,/offscreen/);
        const api="http://127.0.0.1:"+port;
        const post=async(route,body)=>{
            const r=await fetch(api+"/folder-projects/"+route,{method:"POST",headers:{authorization:"Bearer fixture","content-type":"application/json"},body:JSON.stringify(body)});
            const result=await r.json();assert.ok(r.ok,JSON.stringify(result));return result;
        };
        const {sessionId}=await post("open",{directory:root});
        const settings={episodeId:"ep",clipId:"c",size:"864x480",useSavedModel:true};
        const preview=await post(sessionId+"/preview",settings);
        assert.equal(preview.input.model,"fixture::alternate");
        await post(sessionId+"/run",{...settings,model:preview.input.model,attemptId:crypto.randomUUID(),expectedHash:preview.inputHash});
        const deadline=Date.now()+5000;
        while(!(await (await fetch(api+"/fixture-wire")).json()).sent&&Date.now()<deadline)
            await new Promise(resolve=>setTimeout(resolve,50));
        const {wire,sent,wireModel}=await (await fetch(api+"/fixture-wire")).json();
        assert.equal(sent,1);assert.equal(wireModel,"alternate");assert.equal(wire,preview.input.clip.compiledPrompt);
        assert.equal(wire.match(/<scenetrans>/g)?.length,2);
        assert.match(wire,/speaks off screen/);
        assert.deepEqual(errors,[]);
        // The new episode is created through the same original Studio button;
        // its imported original is independent of the previously authored Clip.
        await page.locator("[data-studio-editor-footer]").getByRole("button",{name:"关闭",exact:true}).click();
        await page.locator("[data-studio-segment-editor]").waitFor({state:"hidden"});
        await page.getByRole("button",{name:"添加第 2 集",exact:true}).first().click();
        const episodeModal=page.locator("[data-studio-episode-modal]");
        await episodeModal.getByRole("textbox",{name:"集标题",exact:true}).fill("追加分集");
        await episodeModal.getByLabel("素材类型").selectOption("script");
        await episodeModal.getByRole("textbox",{name:"本集原文"}).fill("新集原文");
        await page.getByRole("button",{name:"保存本集原文",exact:true}).click();
        await page.getByRole("heading",{name:"追加分集",exact:true}).waitFor();
        const newId=JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8")).episodes[1];
        const created=JSON.parse(fs.readFileSync(path.join(root,"episodes",newId,"episode.json"),"utf8"));
        assert.equal(created.sourceText,"新集原文");
        assert.equal(created.sourceFormat,"script");
        await page.locator('[data-studio-workspace="story"]').click();
        await page.locator("[data-studio-chapter-edit-open]").click();
        const sourceEdit=page.getByRole("dialog",{name:"按章编辑原文"});
        await sourceEdit.getByRole("textbox",{name:"第 2 章正文"}).fill("追加后的正式原文");
        await sourceEdit.getByRole("button",{name:"保存原文",exact:true}).click();
        await sourceEdit.waitFor({state:"hidden"});
        const edited=JSON.parse(fs.readFileSync(path.join(root,"episodes",newId,"episode.json"),"utf8"));
        assert.equal(edited.sourceText,"追加后的正式原文");
        assert.equal(fs.readFileSync(path.join(root,"episodes",newId,"script.md"),"utf8"),"");
        assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),stored);
        assert.equal((await (await fetch(api+"/fixture-count")).json()).sent,1);
        assert.deepEqual(errors,[]);
        // Retire the new empty episode through the original menu, then
        // recover it without altering its source or the previous Clip.
        await page.getByRole("button",{name:"第 2 集更多操作",exact:true}).click();
        await page.getByText("移出本集（可恢复）",{exact:true}).click();
        await page.locator("[data-studio-delete-typed]").fill("第 2 集");
        await page.getByRole("button",{name:"移出本集",exact:true}).click();
        await page.waitForFunction(()=>!Array.from(document.querySelectorAll("h1,h2,h3")).some(el=>el.textContent==="追加分集"));
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8")).retiredEpisodes[0].id,newId);
        await page.locator("[data-studio-more-actions]").click();
        await page.getByText("恢复已移出的分集",{exact:true}).hover();
        await page.getByRole("menuitem",{name:"追加分集",exact:true}).click();
        await page.getByRole("heading",{name:"追加分集",exact:true}).waitFor();
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8")).episodes[1],newId);
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,"episodes",newId,"episode.json"),"utf8")).sourceText,"追加后的正式原文");
        assert.equal((await (await fetch(api+"/fixture-count")).json()).sent,1);
        console.log("PASS Studio cross-shot edit, episode append, retire and restore");
        // A brand new project with numbered original chapters uses the same
        // original Studio batch-create action. No copied database episode IDs.
        const blank=path.join(tmp,"blank-project");
        initFolderProject(blank,{id:"blank",title:"新工程"});
        fs.mkdirSync(path.join(blank,"story","chapters"));
        const chapters=["000001-a.md","000002-b.md"];
        for(const [i,name] of chapters.entries())fs.writeFileSync(path.join(blank,"story","chapters",name),"# 原文"+(i+1)+"\n原文正文"+(i+1));
        await page.goto(origin+"/tests/studio-refresh.html?source=folder&dir="+encodeURIComponent(blank));
        await page.getByRole("button",{name:"按原文批量建集",exact:true}).click();
        await page.getByRole("button",{name:"添加第 3 集",exact:true}).first().waitFor();
        const batchIds=JSON.parse(fs.readFileSync(path.join(blank,"project.json"),"utf8")).episodes;
        assert.equal(batchIds.length,2);
        for(const [i,id] of batchIds.entries()){
            const ep=JSON.parse(fs.readFileSync(path.join(blank,"episodes",id,"episode.json"),"utf8"));
            assert.deepEqual(ep.sourceChapterFiles.map(row=>row.file),["story/chapters/"+chapters[i]]);
            assert.equal(fs.readFileSync(path.join(blank,"episodes",id,"script.md"),"utf8"),"");
        }
        assert.equal((await (await fetch(api+"/fixture-count")).json()).sent,1);
        console.log("PASS Studio atomic batch-create from independent original chapters");

    }catch(e){console.log(errors, (await page.locator("body").innerText()).slice(-900));throw e;}
    }else{
    const url=origin+"/tests/folder-project.html?theme="+(process.argv.includes("--dark")?"dark":"light");
    await page.goto(url);
    await page.getByRole("button",{name:"打开工程",exact:true}).click();
    await page.getByTestId("folder-opened").waitFor({timeout:30000});
    await page.getByRole("button",{name:"1",exact:true}).click();
    const editor=page.getByRole("textbox",{name:"正式创作文件编辑"});
    await editor.waitFor();assert.match(await editor.inputValue(),/原正文/);
    assert.equal(await page.getByAltText("主角",{exact:true}).count(),1);
    const refPanel=page.getByTestId("folder-reference-editor");
    await refPanel.getByLabel("选择资产").click();await page.getByText("主角",{exact:true}).last().click();
    await refPanel.getByLabel("选择造型").click();await page.getByText("night",{exact:true}).last().click();
    await refPanel.getByRole("button",{name:"预览影响",exact:true}).click();
    await refPanel.getByText("受影响段 1",{exact:true}).waitFor();
    await refPanel.getByRole("button",{name:"应用改绑",exact:true}).click();
    await page.waitForFunction(()=>Array.from(document.querySelectorAll("img")).some(i=>i.alt==="主角"&&i.src.includes("b.png")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,base+"/episode.json"),"utf8")).defaults.cast.hero.lookId,"night");
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,0);
    const shotField=page.getByRole("textbox",{name:"画面 sa",exact:true});
    await shotField.fill("表单镜头");
    await page.getByRole("button",{name:"保存镜头修改",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="画面 sa"]')?.value==="表单镜头");
    await page.getByText("已保存",{exact:true}).first().waitFor();
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")).shots[0].visual,"表单镜头");
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"{{character:hero.identity}} 原正文");
    put(file,scene);
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="画面 sa"]')?.value==="原镜头A");
    put(prompt,"{{character:hero.identity}} 外部正文");
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="正式创作文件编辑"]')?.value.includes("外部正文"),{},{timeout:15000});
    await editor.fill("{{character:hero.identity}} 本地修改");
    put(prompt,"{{character:hero.identity}} 同字段外部竞争");
    await page.getByRole("button",{name:"保存文件",exact:true}).click();
    await page.getByRole("dialog",{name:"检测到同字段冲突"}).waitFor();
    assert.match(fs.readFileSync(path.join(root,prompt),"utf8"),/外部竞争/);
    await page.getByRole("button",{name:"保留草稿",exact:true}).click();
    assert.match(await editor.inputValue(),/本地修改/);
    await page.getByRole("button",{name:"编辑本场分镜 JSON"}).click();
    const local=structuredClone(scene);local.shots[0].visual="本地镜头";
    await editor.fill(JSON.stringify(local));
    const remote=structuredClone(scene);remote.shots[1].visual="外部镜头";put(file,remote);
    await page.getByRole("button",{name:"保存文件",exact:true}).click();
    await page.getByText("已合并独立修改并保存",{exact:true}).waitFor();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")).shots.map(s=>s.visual),["本地镜头","外部镜头"]);
    await page.getByRole("button",{name:"1",exact:true}).click();assert.match(await editor.inputValue(),/本地修改/);
    await page.getByRole("button",{name:"保存文件",exact:true}).click();
    await page.getByRole("dialog",{name:"检测到同字段冲突"}).waitFor();
    await page.getByRole("button",{name:"明确使用我的正文覆盖当前文件",exact:true}).click();
    await page.getByRole("dialog",{name:"检测到同字段冲突"}).waitFor({state:"hidden"});
    assert.match(fs.readFileSync(path.join(root,prompt),"utf8"),/本地修改/);
    put(file,"broken json");
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await page.getByText("读取或保存未完成，保留最近有效内容和草稿",{exact:true}).waitFor();
    assert.equal(await page.getByTestId("folder-opened").count(),1);
    put(file,{...scene,shots:JSON.parse(JSON.stringify(remote.shots))});
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await editor.fill("{{character:hero.identity}} 刷新后恢复草稿");
    await page.waitForTimeout(300);
    // A genuine session-table replacement emulates the session loss on Backend reload.
    await fetch("http://127.0.0.1:"+port+"/fixture-expire");
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await page.getByText("后台已重连并读取原工程",{exact:true}).waitFor();
    assert.match(await editor.inputValue(),/刷新后恢复草稿/);
    await page.reload();await page.getByTestId("folder-opened").waitFor();
    await page.getByRole("button",{name:"1",exact:true}).click();
    assert.match(await editor.inputValue(),/刷新后恢复草稿/);
    assert.match(fs.readFileSync(path.join(root,prompt),"utf8"),/本地修改/);
    // Saved draft and explicit, single-Clip run through the actual Backend + simulated engine.
    await page.getByRole("button",{name:"保存文件",exact:true}).click();
    await page.getByText("已保存",{exact:true}).first().waitFor();
    const continuity=page.getByTestId("folder-continuity");
    await continuity.waitFor();assert.match(await continuity.innerText(),/不代表实际视频画面或声音已验收/);
    const section=page.getByTestId("folder-execution");
    await section.getByLabel("选择固定视频模型").click();
    await page.getByText("fixed",{exact:true}).last().click();
    await section.getByLabel("尺寸（可选）").fill("864x480");
    // Malformed explicit utterances remain exact preflight blockers, rather
    // than opening a generation confirmation dialog or dropping their timing.
    const validScene=JSON.parse(fs.readFileSync(path.join(root,file),"utf8"));
    const invalidScene=structuredClone(validScene);
    delete invalidScene.shots[0].subtitleUtterances[0].end;
    put(file,invalidScene);
    await section.getByTestId("folder-preflight").click();
    await section.getByText(/DIRECTING_RULES_BLOCKED.*UTTERANCE_SHOT_UNRESOLVED/).waitFor();
    assert.equal(await page.getByRole("dialog",{name:"核对与生成当前段"}).count(),0);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,0);
    put(file,validScene);
    // Restore through the normal external-file refresh path before recomputing
    // the real-input preview; the fixture writes outside the editor event loop.
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    try {
        // Use the stable control rather than the transient accessible name
        // during Ant Design loading/alert transitions. Wait for the actual
        // button to become actionable; never bypass a disabled guard.
        await section.getByTestId("folder-preflight").click();
    } catch(error) {
        const guards=await section.evaluate(el=>({...el.dataset}));
        console.error("Folder preflight recovery diagnostics",JSON.stringify({guards,historyResponses,errors,
            panel:await section.innerText(),button:await section.getByTestId("folder-preflight").evaluate(el=>el.outerHTML),alerts:await page.getByRole("alert").allTextContents()}));
        throw error;
    }
    const modal=page.getByRole("dialog",{name:"核对与生成当前段"});await modal.waitFor();
    assert.match(await modal.innerText(),/刷新后恢复草稿/);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,0);
    await modal.getByRole("button",{name:"生成此段",exact:true}).click();
    await modal.waitFor({state:"hidden"});
    const capture=section.getByRole("button",{name:"归档到工程",exact:true});await capture.waitFor({timeout:20000});
    await capture.click();
    await section.getByText("已核验原任务",{exact:true}).waitFor();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8")),{});
    await section.getByRole("button",{name:"预览版本",exact:true}).click();
    const player=page.getByRole("dialog",{name:"预览版本"});await player.waitFor();assert.equal(await player.locator("video").count(),1);await player.locator("video").evaluate(v=>{v.muted=true;return v.play();});await page.waitForFunction(()=>Array.from(document.querySelectorAll("video")).some(v=>v.duration>0&&v.currentTime>0));await player.getByRole("button",{name:"Close"}).click();
    await section.getByRole("button",{name:"设为当前",exact:true}).click();
    await section.getByText("当前选片",{exact:true}).waitFor();
    assert.ok(JSON.parse(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8")).c.takeId);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,1);
    await page.getByRole("button",{name:"交付剪映",exact:true}).click();
    const delivery=page.getByRole("dialog",{name:"交付剪映"});await delivery.waitFor();
    const download=page.waitForEvent("download");
    await delivery.getByRole("button",{name:"下载剪映草稿",exact:true}).click();
    const zip=await download;const zipPath=path.join(tmp,"draft.zip");await zip.saveAs(zipPath);
    const {unzipSync,strFromU8}=await import("fflate");
    const archive=unzipSync(fs.readFileSync(zipPath));
    const manifest=JSON.parse(strFromU8(archive["manifest.json"]));
    assert.equal(manifest.media.length,1);assert.equal(manifest.media[0].archiveVerified,true);
    assert.equal(manifest.media[0].durationEstimated,false);assert.equal(manifest.subtitles.captionCount,1);assert.match(strFromU8(archive["subtitles/main.srt"]),/你好/);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,1);
    const draftRoot=path.join(tmp,"jianying-drafts");
    fs.mkdirSync(draftRoot);fs.writeFileSync(path.join(draftRoot,"root_meta_info.json"),JSON.stringify({all_draft_store:[]}));
    await page.getByRole("button",{name:"新建剪映草稿",exact:true}).click();
    const localDraft=page.getByRole("dialog",{name:"新建剪映草稿"});
    await localDraft.getByLabel("本机剪映草稿目录").fill(draftRoot);
    await localDraft.getByRole("button",{name:"检查导出内容",exact:true}).click();
    const localResult=page.waitForResponse(r=>r.url().includes("/delivery-import")&&r.request().method()==="POST");
    await localDraft.locator("button:not(.ant-btn-loading):not([disabled])").filter({hasText:/新建剪映草稿/}).click();
    const registered=await localResult,localReceipt=await registered.json();
    assert.equal(registered.status(),200,JSON.stringify(localReceipt));
    assert.equal(localReceipt.result.registered,true);
    await localDraft.waitFor({state:"hidden"});
    const list=JSON.parse(fs.readFileSync(path.join(draftRoot,"root_meta_info.json"),"utf8")).all_draft_store;
    assert.equal(list.length,1);assert.equal(list[0].draft_id,localReceipt.result.draftId);
    const imported=JSON.parse(fs.readFileSync(path.join(localReceipt.result.folder,"delivery-manifest.json"),"utf8"));
    assert.equal(imported.media[0].sha256,manifest.media[0].sha256);
    assert.match(fs.readFileSync(path.join(localReceipt.result.folder,"subtitles","main.srt"),"utf8"),/你好/);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,1);
    // Real browser batch review: the selected Clip is never silently submitted
    // on open or preview, and replay of the retained plan uses the same receipt.
    await page.getByRole("button",{name:"批量生成",exact:true}).click();
    const batch=page.getByRole("dialog",{name:"批量生成"});await batch.waitFor();
    const pick=async(control,name)=>{
        await control.click();
        await control.and(page.locator('[aria-expanded="true"]')).waitFor({state:"visible"});
        const id=await control.getAttribute("aria-controls");
        await page.locator(`[id=${JSON.stringify(id)}]`).getByRole("option",{name,exact:true}).click();
    };
    const batchClips=batch.getByRole("combobox",{name:"明确选择待生成段落（最多64段）"});
    await pick(batchClips,"1 · sc · c");
    await batchClips.press("Escape");
    await batchClips.and(page.locator('[aria-expanded="false"]')).waitFor({state:"visible"});
    await pick(batch.getByRole("combobox",{name:"选择固定视频模型"}),"fixed");
    await batch.getByLabel("尺寸（可选）").fill("864x480");
    await batch.getByRole("button",{name:"核对实际输入",exact:true}).click();
    const submit=batch.getByRole("button",{name:"提交已核对段落 (1)",exact:true});await submit.waitFor();
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,1);
    await submit.and(page.locator(":not([disabled])")).waitFor();
    const submitted=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/batch-run")&&r.request().method()==="POST");
    await submit.click();
    const submission=await submitted;
    assert.equal(submission.status(),201,await submission.text());
    const resume=batch.getByRole("button",{name:"继续原计划（不重复提交） (1)",exact:true});try{await resume.waitFor();}catch(error){console.error(await batch.ariaSnapshot());throw error;}
    await page.waitForFunction(async port=>(await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent===2,port);
    await resume.and(page.locator(":not([disabled])")).waitFor();
    const replayed=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/batch-run")&&r.request().method()==="POST");
    await resume.click();
    const replayResponse=await replayed;
    assert.equal(replayResponse.status(),201,await replayResponse.text());
    await resume.and(page.locator(":not([disabled])")).waitFor();
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,2);
    await batch.getByRole("button",{name:/^关\s*闭$/}).click();
    await batch.waitFor({state:"hidden"});
    assert.ok(JSON.parse(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8")).c.takeId);
    // Current file selections can be reviewed continuously without a compose or
    // generation request. Keep original numbers across an absent middle slot.
    const updatedScene=JSON.parse(fs.readFileSync(path.join(root,file),"utf8"));
    for(const [id,clipId] of [["review-a","review-first"],["review-missing","review-gap"],["review-z","review-last"]]){
        updatedScene.shots.push({id,duration:4,characters:[],visual:id});
        updatedScene.clips.push({id:clipId,shotIds:[id]});put(base+"/prompts/"+clipId+".md","Review fixture");
    }
    put(file,updatedScene);
    const media="media/videos/review.webm";
    fs.mkdirSync(path.dirname(path.join(root,media)),{recursive:true});
    fs.writeFileSync(path.join(root,media),Buffer.from(fs.readFileSync(path.join(import.meta.dirname,"folder-project-review.webm.base64"),"utf8"),"base64"));
    const selections=JSON.parse(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8"));
    selections["review-first"]={file:media};selections["review-last"]={file:media};put(base+"/selections.json",selections);
    const preserved=fs.readFileSync(path.join(root,base+"/selections.json"),"utf8");
    const sentBefore=(await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent;
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await page.getByRole("button",{name:"4",exact:true}).waitFor();
    await page.getByRole("button",{name:"1",exact:true}).click();
    await editor.fill("{{character:hero.identity}} 审片草稿不变");
    const writes=[];const observe=r=>{if(r.method()==="POST")writes.push(new URL(r.url()).pathname);};page.on("request",observe);
    await page.getByRole("button",{name:"连续预览当前分段",exact:true}).click();
    const review=page.getByTestId("folder-continuous-review");await review.waitFor();
    await review.getByText("连续播放 3/4 段 · 缺片自动跳过，原段号保留",{exact:true}).waitFor();
    assert.equal(await review.getByRole("button",{name:"第 3 段 · 暂无可播放选片",exact:true}).isDisabled(),true);
    await review.getByRole("button",{name:"第 2 段",exact:true}).click();
    const reviewVideo=review.getByTestId("folder-review-video");
    await reviewVideo.evaluate(async video=>{if(video.readyState<1)await new Promise(resolve=>video.addEventListener("loadedmetadata",resolve,{once:true})); video.muted=false;video.volume=.37;video.playbackRate=1.25;});
    // User gesture, not programmatic play. The media fixture contains an audio stream.
    await review.getByRole("button",{name:"播放本段",exact:true}).click();
    await review.getByTestId("folder-review-current").filter({hasText:"第 4 段"}).waitFor();
    try { await page.waitForFunction(()=>{const video=document.querySelector('[data-testid="folder-review-video"]'); return video?.readyState>=1&&video.volume===.37&&video.playbackRate===1.25&&!video.muted;}); }
    catch (error) { console.error("review handoff state",await reviewVideo.evaluate(v=>({readyState:v.readyState,paused:v.paused,ended:v.ended,time:v.currentTime,volume:v.volume,rate:v.playbackRate,defaultRate:v.defaultPlaybackRate,muted:v.muted,sourceMatches:v.src===v.currentSrc})));throw error; }
    // Browser policies may reject a new element's play() even after starting
    // the previous one by click; the visible Continue button must cover that case.
    const continueButton=review.getByRole("button",{name:"继续播放",exact:true});
    await page.waitForFunction(()=>{const v=document.querySelector('[data-testid="folder-review-video"]');return v?.currentTime>0||Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="继续播放");});
    const policyBlocked=await continueButton.isVisible();
    if(policyBlocked)await continueButton.click();
    await page.waitForFunction(()=>document.querySelector('[data-testid="folder-review-video"]')?.currentTime>0);
    console.log("Folder audible handoff",policyBlocked?"explicit continuation":"native continuation");
    // Force a single destination play rejection to exercise the fallback even
    // on engines that permit native continuation (then restore real playback).
    await review.getByRole("button",{name:"第 2 段",exact:true}).click();
    await page.waitForFunction(()=>{const v=document.querySelector('[data-testid="folder-review-video"]');return v?.paused&&v.currentTime<.12;});
    await page.evaluate(()=>{const original=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){if(document.querySelector('[data-testid="folder-review-current"]')?.textContent.includes("第 4 段")){HTMLMediaElement.prototype.play=original;return Promise.reject(new DOMException("Fixture autoplay blocked","NotAllowedError"));}return original.call(this);};});
    await review.getByRole("button",{name:"播放本段",exact:true}).click();
    await continueButton.waitFor();assert.equal(await reviewVideo.evaluate(v=>v.muted),false);
    await continueButton.click();
    await page.waitForFunction(()=>document.querySelector('[data-testid="folder-review-video"]')?.currentTime>0);
    // A removed or changed exact selection is not an implicit decision to play a
    // different video. External valid project edits are reflected with a paused source.
    const alternate="media/videos/review-alternate.webm";
    fs.copyFileSync(path.join(root,media),path.join(root,alternate));
    const changedSelections=JSON.parse(preserved);changedSelections["review-last"]={file:alternate};put(base+"/selections.json",changedSelections);
    await page.waitForFunction(()=>{const v=document.querySelector('[data-testid="folder-review-video"]');return v?.currentSrc.includes("review-alternate.webm")&&v.paused;},{},{timeout:15000});
    assert.match(await review.getByTestId("folder-review-current").innerText(),/第 4 段/);
    put(base+"/selections.json",JSON.parse(preserved));
    await page.waitForFunction(()=>{const v=document.querySelector('[data-testid="folder-review-video"]');return v?.currentSrc.includes("review.webm")&&v.paused;},{},{timeout:15000});
    await page.getByRole("dialog",{name:/连续预览当前分段/}).getByRole("button",{name:"Close"}).click();
    await review.waitFor({state:"hidden"});
    page.off("request",observe);
    assert.deepEqual(writes,[]);assert.equal(fs.readFileSync(path.join(root,base+"/selections.json"),"utf8"),preserved);
    assert.match(await editor.inputValue(),/审片草稿不变/);
    assert.equal((await (await fetch("http://127.0.0.1:"+port+"/fixture-count")).json()).sent,sentBefore);
    assert.deepEqual(errors,[]);
    console.log("PASS opened actual folder, external reload, three-way merge, conflict resolution, draft restoration, exact execution and take selection",process.argv.includes("--dark")?"dark":"light");
    }
}finally{await browser?.close();if(server?.close)await server.close();else if(server?.httpServer)await new Promise(resolve=>server.httpServer.close(resolve));if(backend.exitCode===null){const exited=once(backend,"exit");backend.kill();await exited.catch(()=>{});}fs.rmSync(tmp,{recursive:true,force:true});}

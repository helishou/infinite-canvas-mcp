import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { chromium } from "playwright";
const vite = createRequire(new URL("../web/package.json",import.meta.url));
import { initFolderProject } from "@basketikun/canvas-agent/drama/folder-project";

const dev = process.env.CANVAS_TEST_WEB ? null : await (await import(vite.resolve("vite"))).createServer({
    root:path.resolve(import.meta.dirname,"../web"),server:{host:"127.0.0.1",port:0,hmr:false},
});
if(dev)await dev.listen();
const web = process.env.CANVAS_TEST_WEB || "http://127.0.0.1:"+((dev!.httpServer!.address()) as {port:number}).port;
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
for(const id of ["room","other"]){put("assets/scenes/"+id+"/asset.json",{id,kind:"scene",name:id,defaultLook:"main",looks:{main:{main:"ref.png"}}});fs.writeFileSync(path.join(root,"assets/scenes",id,"ref.png"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdIAAAAASUVORK5CYII=","base64"));}
put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
put("episodes/ep/script.md","original");
put("episodes/ep/scenes/sc.json",{id:"sc",shots:[{id:"s1",duration:4,visual:"original shot",characters:[],scene:{assetId:"room"}},{id:"s2",duration:4,characters:[],scene:{assetId:"room"}}],clips:[{id:"c1",shotIds:["s1"]},{id:"c2",shotIds:["s2"]}]});
put("episodes/ep/prompts/c1.md","Original prompt <Picture 1>");
put("episodes/ep/prompts/c2.md","Second <Picture 1>");
fs.mkdirSync(path.join(root,"media/videos"),{recursive:true});
fs.writeFileSync(path.join(root,"media/videos/selected.webm"),Buffer.from(fs.readFileSync(new URL("../web/tests/folder-project-review.webm.base64",import.meta.url),"utf8"),"base64"));
put("episodes/ep/selections.json",{c1:{file:"media/videos/selected.webm"}});
const app=express();
app.use((req:any,res:any,next:any)=>{res.setHeader("Access-Control-Allow-Origin",new URL(web).origin);res.setHeader("Access-Control-Allow-Headers","content-type,authorization");res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");if(req.method==="OPTIONS")res.sendStatus(204);else next();});
app.use(express.json({limit:"2mb"}));registerFolderProjectRoutes(app,{token:"test"});
const forbidden:string[]=[];
app.get("/folder-projects/:sessionId/models",(_req:any,res:any)=>res.json({models:[]}));
app.get("/folder-projects/:sessionId/history",(_req:any,res:any)=>res.json({attempts:[],takes:[],selectionHash:"a".repeat(64)}));
app.all(/.*/,(req:any,res:any)=>{if(req.method!=="GET"&&!req.path.startsWith("/canvas/draft-sessions"))forbidden.push(req.method+" "+req.path);res.json({ok:true,projects:[],folders:[],tasks:[],episodes:[],skills:[],models:[]});});
const server=app.listen(0,"127.0.0.1");await once(server,"listening");
const endpoint="http://127.0.0.1:"+server.address().port;
const browser=await chromium.launch({headless:true,...(process.env.CANVAS_TEST_CHROMIUM?{executablePath:process.env.CANVAS_TEST_CHROMIUM}:{})});
try{
 const page=await browser.newPage({viewport:{width:1600,height:900}});
 page.on("pageerror",e=>console.log("PAGE",e.message));
 await page.addInitScript(({endpoint})=>{localStorage.setItem("backend-url",endpoint);localStorage.setItem("backend-token","test");}, {endpoint});
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(root)+"&episodeId=ep&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.getByRole("button",{name:"在画布中打开本集"}).waitFor({timeout:90000});
 await page.getByRole("button",{name:"在画布中打开本集"}).click();
 const canvas=page.getByTestId("folder-canvas-view");
 await canvas.waitFor({timeout:20000});
 await page.locator('[data-testid="folder-canvas-view"][data-drafts-ready="true"]').waitFor();
 assert.equal(await canvas.locator("[data-folder-node-kind=clip]").count(),2);
 assert.equal(await canvas.locator("[data-folder-node-kind=asset]").count(),2);
 assert.equal(await canvas.locator("[data-connection-id]").count(),2);
 const target=canvas.locator("[data-folder-node-kind=clip]").first();
 await target.getByRole("button",{name:"编辑分段"}).click();
 await page.getByRole("textbox",{name:"视频提示词"}).fill("Edited prompt <Picture 1>");
 await canvas.getByRole("button",{name:/保\s*存/}).click();

 for(let i=0;i<30&&fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8")!=="Edited prompt <Picture 1>";i++)await new Promise(r=>setTimeout(r,100));
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c1.md"),"utf8"),"Edited prompt <Picture 1>");
 await canvas.getByRole("button",{name:/保\s*存/}).waitFor({state:"detached"});
 const node=canvas.locator("[data-folder-node-kind=asset]").filter({hasText:"room"}).locator("header"), rect=await node.boundingBox();
 assert.ok(rect);
 await page.mouse.move(rect.x+25,rect.y+10);await page.mouse.down();await page.mouse.move(rect.x+80,rect.y+50,{steps:5});await page.mouse.up();
 for(let i=0;i<30&&!JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout;i++)await new Promise(r=>setTimeout(r,100));
 assert.ok(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout);
 const candidate=canvas.locator("[data-folder-node-kind=asset]").filter({hasText:"other"});
 const currentClip=canvas.locator("[data-folder-node-kind=clip]").first();
 await candidate.getByRole("button",{name:/拖到分段改绑/}).dragTo(currentClip);
 const dialog=page.getByRole("dialog",{name:"本场环境替换"});
 await dialog.waitFor();
 await dialog.getByRole("button",{name:"应用改绑"}).click();
 for(let i=0;i<30&&JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).shots[0].scene.assetId!=="other";i++)await new Promise(r=>setTimeout(r,100));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/scenes/sc.json"),"utf8")).shots.map(s=>s.scene.assetId),["other","room"]);
 await dialog.waitFor({state:"hidden"});

 await canvas.getByRole("button",{name:"返回制作台",exact:true}).click();
 await canvas.waitFor({state:"detached"});
 assert.ok(page.url().includes("source=folder"));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8")),{c1:{file:"media/videos/selected.webm"}});
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));

 await page.getByRole("button",{name:"在画布中打开本集"}).click();
 await canvas.waitFor();
 await page.locator('[data-testid="folder-canvas-view"][data-drafts-ready="true"]').waitFor();
 const positions=JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/episode.json"),"utf8")).canvasLayout.positions;
 const reopenedRoom=canvas.locator("[data-folder-node-kind=asset]").filter({hasText:"room"});
 const actual=await reopenedRoom.evaluate(el=>({x:parseFloat((el as HTMLElement).style.left),y:parseFloat((el as HTMLElement).style.top)}));
 const roomID=await reopenedRoom.getAttribute("data-node-id");
 assert.deepEqual(actual,positions[roomID!]);
 assert.ok((await canvas.locator("[data-folder-node-kind=clip]").first().innerText()).includes("Edited prompt"));
 await canvas.getByRole("button",{name:/连续预览当前分段/}).click();
 const review=page.getByTestId("folder-continuous-review");
 await review.waitFor();
 assert.match(await review.getByTestId("folder-review-video").getAttribute("src")??"",/folder-projects.*selected\.webm/);
 await page.locator(".ant-modal-close").last().click();
 // Read a change made externally while the canvas remains open.
 put("episodes/ep/prompts/c2.md","External prompt <Picture 1>");
 await canvas.locator("[data-folder-node-kind=clip]").nth(1).getByText("External prompt <Picture 1>").waitFor({timeout:15000});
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
 assert.equal(forbidden.filter(p=>/\/canvas\/projects|\/drama|generation/.test(p)).length,0,JSON.stringify(forbidden));
 console.log("Folder canvas: Studio opening, prompt save, layout reload, scene drop, file preview, external refresh and missing-prompt recovery passed.");
}catch(e){console.log(await browser.contexts()[0]?.pages()[0]?.locator("body").innerText());throw e;}finally{await browser.close();await dev?.close();server.closeAllConnections();server.close();fs.rmSync(path.dirname(root),{recursive:true,force:true});}

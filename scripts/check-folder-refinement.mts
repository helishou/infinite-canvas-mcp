import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {createHash,randomUUID} from "node:crypto";
import type {Page} from "playwright";
import type {Stores} from "../backend/src/stores/index.js";
import {readFolderHistory} from "@basketikun/canvas-agent/drama/folder-execution";
import {readFolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import type {BackendDatabase} from "../backend/src/db.js";

export async function checkRefinement(page:Page,web:string,root:string,db:BackendDatabase){
 const sharp=createRequire(new URL("../backend/package.json",import.meta.url))("sharp");
 const candidate=await sharp({create:{width:64,height:64,channels:3,background:"#284690"}}).png().toBuffer();
 const files=()=>Object.fromEntries(fs.readdirSync(root,{recursive:true,encoding:"utf8"})
    .filter(f=>/^(assets|episodes|media)\/|^project\.json$/.test(f)&&fs.statSync(path.join(root,f)).isFile())
    .map(f=>[f,fs.readFileSync(path.join(root,f)).toString("base64")]));
 const baseline=files(), base=path.join(root,"assets/characters/hero");
 const portrait=()=>fs.readFileSync(path.join(base,JSON.parse(fs.readFileSync(path.join(base,"asset.json"),"utf8")).looks.main.portrait));
 const source=portrait();
 const calls:string[]=[];
 page.on("request",r=>{if(r.method()==="POST")calls.push(new URL(r.url()).pathname);});
 page.on("response",r=>{if(r.status()>=400)console.log(r.status(),new URL(r.url()).pathname);});
 page.setDefaultTimeout(18000);
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(root)+"&episodeId=ep&studioTab=assets",{waitUntil:"domcontentloaded"});
 const asset=page.locator('[data-refinement-asset="hero"][data-look-id="main"]');
 await asset.waitFor({timeout:90000});
 assert.deepEqual(files(),baseline);
 assert.ok(!calls.some(p=>p.endsWith("/refinement/open")));
 const receipt=(action:string)=>page.waitForResponse(r=>r.url().includes("/refinement/"+action)&&r.request().method()==="POST");
 const open=receipt("open");
 await asset.getByText("在画布中精修").click();
 const workspace=await (await open).json();assert.ok(workspace.workspaceId,JSON.stringify(workspace));
 assert.equal(workspace.source.sha256,createHash("sha256").update(source).digest("hex"));
 const host=page.locator("[data-workbench-canvas]");
 await host.locator("[data-node-id]").first().waitFor();
 assert.equal(db.getCanvasProject(workspace.workspaceId)?.nodes.length,1);
 assert.deepEqual(files(),baseline);
 await host.evaluate((el,base64)=>{
   const dt=new DataTransfer();
   dt.items.add(new File([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],"candidate.png",{type:"image/png"}));
   el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));
 },candidate.toString("base64"));
 await host.locator("[data-node-id]").nth(1).waitFor();
 for(let i=0;i<100&&db.getCanvasProject(workspace.workspaceId)?.nodes.length!==2;i++)await new Promise(done=>setTimeout(done,100));
 assert.equal(db.getCanvasProject(workspace.workspaceId)?.nodes.length,2);
 assert.deepEqual(files(),baseline);
 assert.equal(await page.getByTestId("workspace-view-canvas").getAttribute("aria-pressed"),"true");
 await page.getByTestId("workspace-view-production").click();
 await host.waitFor({state:"hidden"});
 assert.equal(await page.getByTestId("workspace-view-production").getAttribute("aria-pressed"),"true");
 await asset.getByText("刷新候选").click();
 await asset.getByText("采纳此图").first().click();
 assert.deepEqual(files(),baseline);
 const adopt=receipt("adopt");
 await page.getByRole("button",{name:"确认采纳"}).click();
 const response=await adopt;assert.ok(response.ok(),await response.text());
 assert.deepEqual(portrait(),candidate);
 assert.deepEqual(fs.readFileSync(path.join(base,"base.png")),source);
 await asset.getByText("恢复上一版").click();
 const restore=receipt("restore");
 await page.getByRole("button",{name:"确认恢复"}).click();
 const restored=await restore;assert.ok(restored.ok(),await restored.text());
 assert.deepEqual(portrait(),source);
 assert.ok(!calls.some(p=>/generation|\/tasks$/.test(p)),JSON.stringify(calls));
 console.log("Studio role refinement: source, Canvas paste, unchanged files, adopt and restore passed");
}

// Synthetic successful child/log/archive, created only in the isolated browser
// fixture. The actual original H3 canvas, candidate discovery, writeback and
// history selection all use production UI and Backend APIs.
export async function checkClipRefinement(page:Page,web:string,root:string,stores:Stores){
 const base=path.join(root,"episodes/ep"),promptFile=path.join(base,"prompts/c1.md"),sceneFile=path.join(base,"scenes/sc.json"),selectionFile=path.join(base,"selections.json");
 const prompt=fs.readFileSync(promptFile,"utf8"),scene=fs.readFileSync(sceneFile,"utf8"),originalSelection=fs.readFileSync(selectionFile,"utf8");
 const previous=JSON.parse(originalSelection).c1.file,previousBytes=fs.readFileSync(path.join(root,previous));
 const video=Buffer.from(fs.readFileSync(new URL("../web/tests/folder-project-video.webm.base64",import.meta.url),"utf8"),"base64");
 const receipt=(action:string)=>page.waitForResponse(r=>r.url().includes("/clip-refinement/"+action)&&r.request().method()==="POST");
 const noFormalChange=()=>{assert.equal(fs.readFileSync(promptFile,"utf8"),prompt);assert.equal(fs.readFileSync(sceneFile,"utf8"),scene);assert.equal(fs.readFileSync(selectionFile,"utf8"),originalSelection);};
 const calls:string[]=[];page.on("request",r=>{if(r.method()==="POST")calls.push(new URL(r.url()).pathname);});
 await page.goto(web+"/drama-studio?source=folder&dir="+encodeURIComponent(root)+"&episodeId=ep&workspace=shots",{waitUntil:"domcontentloaded"});
 await page.locator("[data-studio-open-segment-title]").first().click({timeout:90000});
 // Ant Design places data attributes on a zero-area portal root. The
 // actual dialog panel, not that wrapper, is the visible editing surface.
 const editor=page.locator("[data-studio-segment-editor] [role=dialog]");
 const opened=receipt("open");await editor.getByRole("button",{name:"精修镜头",exact:true}).click();
 const response=await opened;assert.ok(response.ok(),await response.text());const workspace=await response.json();
 const host=page.locator("[data-workbench-canvas]");
 await host.locator('[data-node-id="'+workspace.nodeId+'"]').waitFor({timeout:30000});
 await editor.waitFor({state:"hidden"});
 const canvas=stores.projects.get(workspace.workspaceId)!;
 assert.ok(!canvas.episodeId);const node=canvas.nodes[0] as any;
 assert.equal(node.type,"minimax-h3:video");const segment=node.metadata.segments[0];
 assert.equal(segment.prompt,prompt);assert.equal(segment.referenceBindings.length,1);
 assert.ok(segment.resultStorageKey,"selected video is available in the isolated canvas");noFormalChange();
 const ref=segment.referenceBindings[0],submitted={...ref,sha256:stores.media.meta(ref.storageKey)!.sha256};
 const archive=stores.media.store(video,{name:"candidate.webm",mimeType:"video/webm",category:"output"});
 const binding={projectId:workspace.workspaceId,nodeId:workspace.nodeId,segmentId:workspace.segmentId};
 const log=stores.logs.create({...binding,platform:"selected-video-model",status:"queued",outputs:[],references:[submitted],inputCounts:{image:1,video:0,audio:0},params:{submission:{actualReferences:[submitted]}},startedAt:new Date().toISOString(),durationMs:1,model:"fixture::alternate",prompt:"Reviewed alternate prompt <Picture 1>"});
 const task=stores.tasks.create(randomUUID(),"canvas-video",{params:{canvasBinding:{...binding,generationLogId:log.id}}},{...binding});
 const outputs=[{storageKey:archive.storageKey,mimeType:"video/webm"}];
 stores.tasks.update(task.id,{status:"succeeded",progress:1,result:{media:outputs}});
 stores.tasks.addEvent(task.id,"engine_video_request",{effectiveSize:{size:"864x480"}});
 stores.logs.update(log.id,{runtimeTaskId:task.id,status:"success",outputs});
 noFormalChange();
 const candidates=receipt("candidates");
 await page.getByTestId("workspace-view-production").click();await host.waitFor({state:"hidden"});
 const listing=await candidates;assert.ok(listing.ok(),await listing.text());assert.equal((await listing.json()).candidates.length,1);
 const modal=page.getByRole("dialog",{name:"片段精修候选"});
 await modal.waitFor();
 await editor.waitFor({state:"hidden"});
 await modal.getByRole("button",{name:"仅采用此视频"}).click();noFormalChange();
 const confirmation=modal.getByRole("button",{name:"确认采用",exact:true});
 const adoption=await Promise.all([receipt("adopt"),confirmation.click()]).then(([response])=>response).catch(async error=>{
     throw new Error("Clip adoption did not submit: "+JSON.stringify({calls,visible:await modal.isVisible(),text:await modal.innerText().catch(()=>null),enabled:await confirmation.isEnabled().catch(()=>false)}),{cause:error});
 });assert.ok(adoption.ok(),await adoption.text());const adopted=await adoption.json();
 const picked=JSON.parse(fs.readFileSync(selectionFile,"utf8")).c1;
 assert.equal(picked.takeId,adopted.take.id);assert.deepEqual(fs.readFileSync(path.join(root,picked.file)),video);
 assert.equal(fs.readFileSync(promptFile,"utf8"),prompt);assert.equal(fs.readFileSync(sceneFile,"utf8"),scene);
 const choose=modal.getByRole("button",{name:"选择性采纳",exact:true});
 await choose.click();
 await modal.getByRole("checkbox",{name:"正文",exact:true}).check();
 await modal.getByRole("checkbox",{name:"视频模型",exact:true}).check();
 await modal.getByRole("checkbox",{name:"实际生成尺寸",exact:true}).check();
 const beforeReview=fs.readFileSync(selectionFile,"utf8");
 const reviewed=receipt("author-preview");await modal.getByRole("button",{name:"预览差异",exact:true}).click();
 const preview=await reviewed;assert.ok(preview.ok(),await preview.text());
 await modal.getByText("采纳后",{exact:true}).waitFor();
 assert.equal(fs.readFileSync(promptFile,"utf8"),prompt);
 assert.equal(fs.readFileSync(sceneFile,"utf8"),scene);
 const applied=receipt("author-apply");await modal.getByRole("button",{name:"确认选择性采纳",exact:true}).click();
 const appliedResponse=await applied;assert.ok(appliedResponse.ok(),await appliedResponse.text());
 assert.equal(fs.readFileSync(promptFile,"utf8"),"Reviewed alternate prompt <Picture 1>");
 const newScene=JSON.parse(fs.readFileSync(sceneFile,"utf8"));assert.equal(newScene.clips[0].videoModel,"fixture::alternate");assert.equal(newScene.clips[0].videoSize,"864x480");
 assert.deepEqual(newScene.shots,JSON.parse(scene).shots);assert.equal(fs.readFileSync(selectionFile,"utf8"),beforeReview);
 assert.deepEqual(fs.readFileSync(path.join(root,previous)),previousBytes);
 const history=readFolderHistory(readFolderProject(root),"ep","c1"),old=history.takes.find(t=>t.sha256===createHash("sha256").update(previousBytes).digest("hex"));
 assert.ok(old);assert.equal(history.takes.length,2);assert.deepEqual(fs.readFileSync(path.join(root,old.file)),previousBytes);
 await modal.getByRole("button",{name:"关闭",exact:true}).last().click();
 await modal.waitFor({state:"hidden"});
 await editor.waitFor({state:"visible"});
 await editor.locator('[data-studio-editor-tab="prompt"]').click();
 await page.waitForFunction(()=>{const field=document.querySelector("[data-studio-seg-prompt-input]");return field&&(field instanceof HTMLTextAreaElement?field.value:field.textContent)?.includes("Reviewed alternate prompt");});
 await editor.locator("[data-studio-history-toggle]").click();
 const oldVersion=editor.locator('[data-studio-version="'+old.id+'"]');
 await oldVersion.locator("[data-studio-version-set-current]").click();
 const revert=page.waitForResponse(r=>/\/folder-projects\/[^/]+\/adopt$/.test(new URL(r.url()).pathname)&&r.request().method()==="POST");
 await page.getByRole("button",{name:"设为当前",exact:true}).last().click();
 const restored=await revert;assert.ok(restored.ok(),await restored.text());
 assert.equal(JSON.parse(fs.readFileSync(selectionFile,"utf8")).c1.takeId,old.id);
 assert.equal(fs.readFileSync(promptFile,"utf8"),"Reviewed alternate prompt <Picture 1>");
 assert.equal(readFolderHistory(readFolderProject(root),"ep","c1").takes.length,2);
 assert.ok(!calls.some(p=>/\/generation|\/tasks$/.test(p)),JSON.stringify(calls));
 console.log("Studio Clip refinement: original H3 canvas, verified synthetic child, video-only adoption, selective authoring and historical video restore passed");
}

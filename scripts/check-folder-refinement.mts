import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {createHash} from "node:crypto";
import type {Page} from "playwright";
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

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const root=path.resolve(import.meta.dirname,"..");
const requireWeb=createRequire(path.join(root,"web/package.json"));
const {createServer}=await import(pathToFileURL(requireWeb.resolve("vite")).href);
const directory=await fs.mkdtemp(path.join(os.tmpdir(),"jianying-delivery-browser-"));
const fixture=path.join(root,"web","delivery-fixture-"+path.basename(directory));
process.env.CANVAS_TEST_VITE_CACHE=path.join(directory,"vite");
let vite,browser;
try {
    await fs.mkdir(fixture);
    await fs.writeFile(path.join(fixture,"index.html"),'<html><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>');
    await fs.writeFile(path.join(fixture,"main.tsx"),`
        import React,{useState} from "react";import {createRoot} from "react-dom/client";
        import {StudioJianyingDelivery} from "@/pages/drama-studio/studio-jianying-delivery";
        import {useBackendStore} from "@/stores/use-backend-store";
        import "@/index.css";
        useBackendStore.setState({url:window.location.origin,token:"test",connected:true});
        function Fixture(){const [r,setR]=useState("r1");return <><button id="change" onClick={()=>setR("r2")}>Change preflight</button><StudioJianyingDelivery episodeId="ep" title="交付" input={{draftRoot:"",captions:true,revision:r}} disabled={false} refreshKey="1"/></>}
        createRoot(document.getElementById("root")!).render(<Fixture/>);
    `);
    vite=await createServer({root:path.join(root,"web"),configFile:path.join(root,"web","vite.config.ts"),server:{host:"127.0.0.1",port:0}});
    await vite.listen();
    const address=vite.httpServer.address(),base="http://127.0.0.1:"+address.port;
    browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{}),args:["--no-sandbox"]});
    const page=await browser.newPage({acceptDownloads:true});
    const requests=[], rev="a".repeat(64);
    await page.route("**/drama/episodes/ep/production/jianying/**",async route=>{
        const req=route.request(),p=new URL(req.url()).pathname;requests.push({path:p,method:req.method(),body:req.method()==="POST"?req.postDataJSON():null});
        if(p.endsWith("/deliveries"))return route.fulfill({json:{ok:true,deliveries:[{deliveryId:"d1",episodeId:"ep",productionRevision:3,completedAt:"2026-12-30T00:00:00Z",mode:"zip",clips:3,status:"exported"}]}});
        if(p.endsWith("/delivery-preview"))return route.fulfill({json:{ok:true,revision:rev,manifest:{episodeId:"ep"},summary:{replacedClips:1,newClips:0,subtitleOnlyClips:1,unchangedClips:2,removedClips:0,unavailableClips:0,newVideoFiles:1},addedMediaBytes:2500,subtitleChanged:true,warnings:[],changes:[{targetId:"s2",kind:"video_replaced",current:{order:2},durationDeltaMs:500,warnings:["核对剪辑出点"]}]}});
        if(p.endsWith("/delivery-incremental")) return route.fulfill({contentType:"application/zip",body:Buffer.from([80,75,5,6,...Array(18).fill(0)])});
        return route.fulfill({status:404,body:"fixture"});
    });
    await page.goto(base+"/"+path.basename(fixture)+"/index.html");
    await page.getByRole("button",{name:"查看本次变化"}).click({timeout:60000});
    await page.getByText("视频替换 1",{exact:true}).waitFor();
    assert.match(await page.locator("[data-studio-jianying-difference]").innerText(),/实际新增文件 1/);
    await page.locator("#change").click();
    await page.waitForFunction(()=>!document.querySelector("[data-studio-jianying-difference]"));
    await page.getByRole("button",{name:"查看本次变化"}).click();
    await page.getByText("视频替换 1",{exact:true}).waitFor();
    const download=page.waitForEvent("download");
    await page.getByRole("button",{name:"仅导出变化素材"}).click();
    assert.match((await download).suggestedFilename(),/返修素材.zip$/);
    const submit=requests.findLast(r=>r.path.endsWith("delivery-incremental"));
    assert.equal(submit.body.revision,"r2");assert.equal(submit.body.baselineId,"d1");assert.equal(submit.body.deliveryRevision,rev);
    assert.ok(requests.every(r=>r.path.includes("/jianying/")));
    console.log("PASS Studio incremental delivery preview, invalidation, exact revision and ZIP request");
} finally {await browser?.close();await vite?.close();await fs.rm(fixture,{recursive:true,force:true});await fs.rm(directory,{recursive:true,force:true});}

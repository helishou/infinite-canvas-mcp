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
const temp=await fs.mkdtemp(path.join(os.tmpdir(),"dialogue-ui-"));
const fixture=path.join(root,"web","dialogue-repair-fixture-"+path.basename(temp));
process.env.CANVAS_TEST_VITE_CACHE=path.join(temp,"vite");
let vite,browser;
try {
    await fs.mkdir(fixture);
    await fs.writeFile(path.join(fixture,"index.html"),'<html><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>');
    await fs.writeFile(path.join(fixture,"main.tsx"),`
        import React from "react"; import {createRoot} from "react-dom/client";
        import {App,ConfigProvider} from "antd"; import {createInstance} from "i18next";import {I18nextProvider} from "react-i18next";
        import zhCN from "@/i18n/locales/zh-CN";import {StudioEpisodeDialogueAudit} from "@/pages/drama-studio/studio-dialogue-audit";
        const i=createInstance(); await i.init({lng:"zh-CN",resources:{"zh-CN":{translation:zhCN}},initAsync:false});
        createRoot(document.getElementById("root")!).render(<I18nextProvider i18n={i}><ConfigProvider><App>
            <StudioEpisodeDialogueAudit dramaId="drama" episodeId="ep" revision={4} sourceHash="source" finalKey="video:final"
                clips={[{targetId:"s1",storageKey:"video:one",generationLogId:"g1",label:"第1段"},{targetId:"s2",storageKey:"video:two",generationLogId:"g2",label:"第2段"}]}
                onLocateSegment={id=>document.body.dataset.located=id} onRepairQueued={()=>document.body.dataset.queued="yes"}/>
        </App></ConfigProvider></I18nextProvider>);
    `);
    vite=await createServer({configFile:path.join(root,"web/vite.config.ts"),root:path.join(root,"web"),server:{host:"127.0.0.1",port:0,hmr:false}});
    await vite.listen();
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const p=await browser.newPage({viewport:{width:1440,height:900}}), errors=[], requests=[];
    p.on("pageerror",e=>{errors.push(e.message);console.error("PAGEERR",e.message)});p.on("console",m=>{if(m.type()==="error")console.error("BROWSER",m.text())});
    const base="http://127.0.0.1:"+vite.httpServer.address().port;
    await p.addInitScript(base=>sessionStorage.setItem("backend-connection",JSON.stringify({url:base,token:"fixture"})),base);
    const evidence={taskId:"audit-fixture",evidenceToken:"a".repeat(64)};
    const result={ok:true,state:"ready",sourceHash:"source",revision:4,total:2,completed:2,progress:1,segments:[
        {targetId:"s1",storageKey:"video:one",generationLogId:"g1",plan:[],report:{status:"matched",lines:[],note:""}},
        {targetId:"s2",storageKey:"video:two",generationLogId:"g2",plan:[],repairEvidence:evidence,report:{status:"review",lines:[],note:"疑似漏词",unmatchedSpeech:[]}},
    ]};
    await p.route(url=>url.pathname.startsWith("/drama/episodes/")||url.pathname.startsWith("/drama/drama/pipeline/"),async r=>{
        const req=r.request();requests.push({method:req.method(),path:new URL(req.url()).pathname,body:req.postDataJSON()});
        if(req.url().includes("final-dialogue-audit"))return r.fulfill({json:{...result,total:1,completed:1,technical:{state:"verified",width:1920,height:1080,durationMs:4000,hasAudio:true},segments:[{targetId:"__final__",storageKey:"video:final",plan:[],report:{status:"review",lines:[],note:"成片疑点"},affectedTargetIds:["s2"]}]}});
        if(req.url().includes("/pipeline/segments/generate"))return r.fulfill({json:{ok:true,created:1}});
        return r.fulfill({json:result});
    });
    await p.route(url=>url.pathname.startsWith("/media/"),r=>r.fulfill({status:404,body:"fixture media"}));
    await p.goto(base+"/"+path.basename(fixture)+"/index.html");
    await p.locator("[data-studio-dialogue-audit]").click({timeout:60000});
    await p.getByRole("button",{name:"返修本段…"}).waitFor();
    assert.equal(await p.getByRole("button",{name:"返修本段…"}).count(),1);
    await p.getByRole("button",{name:"返修本段…"}).click();
    await p.getByText("仅重新生成这一段？",{exact:true}).last().waitFor();
    await p.getByRole("button",{name:/^取\s*消$/}).click();
    assert.equal(requests.filter(x=>x.path.includes("/pipeline/segments/generate")).length,0);
    await p.getByRole("button",{name:"返修本段…"}).click();
    await p.getByRole("button",{name:/确认返修本段/}).click();
    await p.waitForFunction(()=>document.body.dataset.queued==="yes");
    assert.equal(await p.locator("body").getAttribute("data-located"),"s2");
    assert.deepEqual(requests.filter(x=>x.path.includes("/pipeline/segments/generate")).map(x=>x.body),[{episodeId:"ep",segmentIds:["s2"],dialogueRepair:evidence}]);
    await p.locator("[data-studio-final-dialogue-audit]").click();
    await p.locator("[data-final-technical-proof]").waitFor();
    assert.match(await p.locator("[data-final-technical-proof]").innerText(),/音画技术核验.*1920×1080.*不证明/);
    assert.equal(await p.getByRole("button",{name:"返修本段…"}).count(),0);
    assert.equal(requests.filter(x=>x.path.includes("final-dialogue-audit")&&x.method==="POST").length,0);
    assert.deepEqual(errors,[]);
    console.log("PASS browser: single repair confirmation/cancellation, exact target, final technical verification without ASR");
}finally{
    await browser?.close();await vite?.close();await fs.rm(fixture,{recursive:true,force:true});await fs.rm(temp,{recursive:true,force:true});
}

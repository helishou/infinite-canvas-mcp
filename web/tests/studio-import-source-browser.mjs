import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { once } from "node:events";
import { fork } from "node:child_process";
import { chromium } from "playwright";
import { createServer, preview } from "vite";

const productionDist = process.env.STUDIO_PRODUCTION_DIST;
const server = await (productionDist ? preview({ root: path.resolve(import.meta.dirname, ".."), build: { outDir: productionDist }, preview: { port: 0, host: "127.0.0.1" } }) : createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["index.html", "tests/studio-refresh.html"] },
}));
const importedText = "内景·茶馆·白天\n小叶放下一只刻有字的铜铃。";
const ep = {
    id: "ep1", canvasId: "canvas1", dramaId: "demo", episodeNumber: 1, title: "第一集",
    synopsis: "  ", fullPlot: "", sourceFormat: "script", sourceText: importedText,
};
const production = { episodeId: ep.id, revision: 1, draft: {} };
// --sqlite replaces the in-memory recovery API with the actual Backend HTTP route and a disposable SQLite file.
const sqlite = process.argv.includes("--sqlite");
const sqliteDir = sqlite ? await fs.mkdtemp(path.join(os.tmpdir(),"studio-source-browser-")) : null;
let fixture, backendBase, sqliteChoice, sqliteReads = 0;
async function startFixture() {
    const child = fork(path.join(import.meta.dirname,"studio-source-sqlite-fixture.ts"),[sqliteDir],{
        cwd:path.resolve(import.meta.dirname,"../../backend"),
        execArgv:["--import",new URL("../../backend/node_modules/tsx/dist/loader.mjs",import.meta.url).href],
    });
    fixture=child;
    return new Promise((resolve,reject)=>{
        child.once("error",reject); child.once("exit",code=>reject(new Error("SQLite fixture exited: "+code)));
        child.once("message",({url})=>resolve(url));
    });
}
async function closeFixture(){
    if (!fixture?.connected) return;
    const closed=once(fixture,"exit"); fixture.disconnect(); await closed; fixture=undefined;
}
let browser;
try {
    if (!productionDist) await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: process.env.CHROMIUM_TEST_ARGS?.split(" ").filter(Boolean) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // Use the Backend contract even in the full app. Do not set the Studio store or select a tab directly.
    await page.addInitScript(() => sessionStorage.setItem("backend-connection", JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"})));
    const submits = [], writes = [], pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const other = { ...ep, id: "ep2", canvasId: "canvas2", episodeNumber: 2, title: "第二集", sourceText: "河边\n另一段剧本。" };
    const options = { candidates: ["asset-a", "asset-b", "projection"].map((id, i) => ({
        dramaId: "demo", sourceProjectId: "shared", sourceNodeId: "node-" + id, assetId: id, name: "同名角色",
        kind: "character", sourceType: i < 2 ? "library" : "projection", selectable: i < 2, identityRevision: 4, sourceRevision: 12,
    })), resolution: { version: 1, action: "retry_create_with_shared_source", allowIndependent: true, committed:false },
        opIndex:0,opType:"create_manual_director_asset",
        code: "CHARACTER_SHARED_SOURCE_AMBIGUOUS", path: "request.ops.0", message: "请选择共享来源" };
    let dropped = false, stale = false, receipts = 0, saved;
    let outcome = "failed", multiple = false, episodeGate;

    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin === origin && req.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = { ok: true, assets: [], episodes: [], tasks: [], projects: [], logs: [], versions: [], clipVideos: [],
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true, sharedAssetCanvasId: "shared" },{id:"donor",name:"来源作品",isDrama:true,sharedAssetCanvasId:"donor-shared"}], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (sqlite && outcome === "choose" && /^\/drama\/episodes\/ep1\/production(?:$|\/(?:ops$|preflight$|operations\/))/.test(url.pathname)) {
            const payload = req.method()==="POST" ? req.postDataJSON() : undefined;
            const reply=await fetch(backendBase+url.pathname,{method:req.method(),headers:{"content-type":"application/json"},...(payload?{body:JSON.stringify(payload)}:{})});
            const result=await reply.json();
            if (url.pathname.endsWith("/ops")) {
                writes.push(payload);
                if (reply.status===409) {
                    assert.equal(result.diagnostics[0].code,"CHARACTER_SHARED_SOURCE_AMBIGUOUS");
                    sqliteChoice=result.diagnostics[0].candidates.find(c=>c.assetId==="asset-b");
                }
                if (reply.ok && payload.ops[0].assetPlan.sharedSource && !dropped) {
                    dropped=true; return route.abort(); // lose the response only AFTER the real SQLite commit
                }
            }
            if (url.pathname.endsWith("/receipt")) { sqliteReads++; assert.equal(result.found,true); }
            return route.fulfill({status:reply.status,json:result});
        }
        if(url.pathname==="/canvas/projects")json.projects=[{id:"shared"},{id:"donor-shared"}];
        if(url.pathname==="/canvas/projects/donor-shared") json.project={id:"donor-shared",revision:1,nodes:[{id:"donor-node",type:"character",title:"崇良",metadata:{characterName:"崇良",characterImages:[]}}],connections:[]};
        if(url.pathname==="/drama/projects/demo/import-work-assets") {
            const payload=req.postDataJSON(); writes.push(payload);
            if(payload.previewOnly) return route.fulfill({json:{ok:true,imported:0,skipped:[],nodes:[],candidates:[{sourceNodeId:"donor-node",kind:"character",name:"崇良",sourceAssetId:"donor-asset",sourceIdentityRevision:1,sourceRevision:2,
                targets:[{targetNodeId:"target-a",name:"崇良",assetId:"asset-a",targetIdentityRevision:4,targetSourceRevision:5,selectable:true},
                {targetNodeId:"target-b",name:"崇良",assetId:"asset-b",targetIdentityRevision:8,targetSourceRevision:9,selectable:false,reason:"已有另一来源"}]}]}});
            return route.fulfill({json:{ok:true,imported:1,replaced:1,skipped:[],nodes:[]}});
        }
        if (url.pathname === "/config") json.token = "fixture";
        if (url.pathname === "/drama/demo/pipeline/status") Object.assign(json, { pipelineState: "draft", jobs: [], segmentJobs: [] });
        if (url.pathname === "/drama/projects/demo/episodes") {
            if (episodeGate) await episodeGate.promise;
            json.episodes = multiple ? [ep, other] : [ep];
        }
        if (url.pathname === "/drama/episodes/ep1/production") json.production = production;
        if (url.pathname === "/drama/episodes/ep2/production") json.production = { episodeId: other.id, revision: 1, draft: {} };
        if (outcome === "choose" && url.pathname.endsWith("/receipt")) {
            receipts++;
            if (receipts === 1) return route.fulfill({ status: 503, json: { error: "receipt unavailable" } });
            return route.fulfill({ json: { ok: true, found: true, production: saved } });
        }
        if (url.pathname === "/drama/episodes/ep1/production/ops") {
            const body = req.postDataJSON();
            writes.push(body);
            if (outcome === "choose" && body.ops[0].assetPlan.asset_name === "同名角色") {
                if (!body.ops[0].assetPlan.sharedSource) return route.fulfill({ status: 409, json: { ok: false, error: "请选择共享来源", diagnostics: [options] } });
                if (!stale) {
                    stale = true;
                    const next = { ...options, code:"SHARED_SOURCE_SELECTION_STALE",resolution:{ ...options.resolution,allowIndependent:false },
                        candidates:options.candidates.map(c => ({...c, sourceRevision:13})) };
                    return route.fulfill({ status:409, json:{ ok:false,error:"来源已更新，请重选",diagnostics:[next] } });
                }
                const source = body.ops[0].assetPlan.sharedSource;
                production.draft.director.source.asset_plan.push({ ...body.ops[0].assetPlan, id: source.assetId });
                ++production.revision; saved = structuredClone(production); dropped = true; return route.abort();
            }
            for (const op of body.ops) {
                if (op.type === "set_director_brief") production.draft.director = { source: { version: 2, asset_plan: [] } };
                if (op.type === "create_manual_director_asset") production.draft.director.source.asset_plan.push(op.assetPlan);
            }
            json.production = { ...production, revision: ++production.revision };
        }
        if (url.pathname === "/drama/episodes/ep1") Object.assign(json, { episode: ep, canvas: { id: ep.canvasId, nodes: [] } });
        if (url.pathname === "/drama/episodes/ep2") Object.assign(json, { episode: other, canvas: { id: other.canvasId, nodes: [] } });
        if (url.pathname === "/canvas/projects/canvas2") json.project = { id: other.canvasId, nodes: [], revision: 1 };
        if (url.pathname === "/canvas/projects/canvas1") json.project = { id: ep.canvasId, nodes: [], revision: 1 };
        if (url.pathname === "/canvas/generation") {
            submits.push(req.postDataJSON());
            json.taskId = "extract";
        }
        if (url.pathname === "/tasks/extract") {
            json.task = outcome === "failed"
                ? { status: "failed", error: "测试文本模型超时" }
                : { status: "succeeded", result: { texts: [{ content: JSON.stringify({
                    characters: outcome === "empty" ? [] : outcome === "choose" ? [{ name: "同名角色", appearance: "保留原始描述" }, { name: "另一角色", appearance: "后续独立项" }] : [{ name: "小叶", appearance: "黑发蓝衣" }],
                    props: [], scenes: [],
                }) }] } };
        }
        return route.fulfill({ json });
    });
    const entry = productionDist || process.argv.includes("--real-route") ? "/drama-studio" : "/tests/studio-refresh.html";
    page.setDefaultTimeout(25000);
    await page.goto(origin + entry + "?dramaId=demo",{waitUntil:"domcontentloaded"});
    await page.getByRole("button", { name: "项目资产", exact: true }).click();
    await page.getByRole("button",{name:"关联已有作品素材"}).click();
    const box=page.locator("[data-studio-cast-work-import-body]");
    await box.getByText("崇良",{exact:true}).click();
    await page.getByRole("button",{name:"导入到本项目",exact:true}).click();
    const candidate=box.locator("[data-import-candidate=donor-node]");
    await candidate.waitFor();
    assert.equal(writes.filter(w=>w.previewOnly).length,1);
    assert.equal(await page.getByRole("button",{name:"确认所选操作"}).isDisabled(),true);
    assert.equal(await candidate.getByRole("button",{name:/已有另一来源/}).isDisabled(),true);
    await candidate.getByRole("button",{name:/target-a/}).click();
    await page.getByRole("button",{name:"确认所选操作"}).click();
    await box.waitFor({state:"hidden"});
    const final=writes.at(-1);
    assert.deepEqual(final.assets[0].replacement,{targetNodeId:"target-a",sourceAssetId:"donor-asset",targetAssetId:"asset-a",sourceIdentityRevision:1,sourceRevision:2,targetIdentityRevision:4,targetSourceRevision:5,confirmed:true});
    console.log("PASS actual Studio import modal: explicit exact selection, disabled conflicting candidate, one preview then one confirmed mutation");
}finally{await browser?.close();await server.close();}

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
        env:{...process.env,INFINITE_CANVAS_DATA_DIR:sqliteDir,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"},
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
    const mobile = process.argv.includes("--mobile");
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    // Use the Backend contract even in the full app. Do not set the Studio store or select a tab directly.
    await page.addInitScript(() => sessionStorage.setItem("backend-connection", JSON.stringify({url:"http://127.0.0.1:17370",token:"fixture"})));
    const submits = [], writes = [], pageErrors = [];
    page.on("pageerror", error => { pageErrors.push(error.message); console.error("Browser page error:", error.message); });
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
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true, sharedAssetCanvasId: "shared" }], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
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
    page.setDefaultTimeout(60000);
    await page.goto(origin + entry + "?dramaId=demo",{waitUntil:"domcontentloaded"});
    await page.getByRole("button", { name: "项目资产", exact: true }).click();
    if (process.argv.includes("--adoption")) {
        const { checkPendingAdoption } = await import("./studio-shared-image-adoption.mjs");
        await checkPendingAdoption(page);
        assert.equal(submits.length, 0);
        assert.deepEqual(pageErrors, []);
    } else {
    if (mobile) await page.locator("[data-asset-tools-toggle]").click();
    const episode = page.getByLabel("提取设定的剧集");
    await page.waitForFunction(() => document.querySelector('[aria-label="提取设定的剧集"]')?.value === "ep1");
    assert.equal(await episode.inputValue(), "ep1");
    assert.equal(new URL(page.url()).searchParams.get("studioTab"),"assets");
    assert.equal(submits.length, 0, "import and opening assets must not silently submit a model job");
    const extract = page.getByRole("button", { name: "从剧本提取设定", exact: true });
    const status = page.locator("[data-studio-extract-status]");
    await extract.click();
    await status.getByText(/提取失败：测试文本模型超时/).waitFor();
    assert.equal(submits[0].mode, "text");
    assert.ok(submits[0].prompt.includes(importedText));
    assert.equal(writes.length, 0);
    outcome = "empty";
    await extract.click();
    await status.getByText(/本次提取没有新增设定/).waitFor();
    assert.equal(writes.length, 0);
    outcome = "success";
    await extract.click();
    await status.getByText(/已新增 1 项设定/).waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].ops.map(op => op.type), ["set_director_brief", "create_manual_director_asset"]);
    assert.equal(writes[0].ops[1].assetPlan.asset_name, "小叶");
    assert.ok(submits.every(job => job.mode === "text"), "asset extraction must not generate images");
    console.log("PASS Studio imported script extraction: exact input, auto-selection, failure vs empty, retry and asset write");

    if (sqlite) backendBase=await startFixture();
    outcome = "choose";
    await extract.click();
    const picker = page.getByRole("dialog", {name:"选择「同名角色」的共享来源"});
    await picker.waitFor();
    const geometry=await picker.boundingBox();
    assert.ok(geometry && geometry.x >= -1 && geometry.x + geometry.width <= page.viewportSize().width + 1,"picker fits the actual viewport");
    assert.equal(await picker.getByRole("radio", { checked:true }).count(), 0, "never silently select the first match");
    if (!sqlite) assert.equal(await picker.getByRole("radio").nth(2).isDisabled(), true, "unverified projection cannot authorize an edit");
    assert.equal(await picker.getByRole("link", { name:"查看原节点" }).nth(1).getAttribute("href"), "/canvas/shared?nodeId=node-asset-b");
    await picker.getByRole("radio").nth(1).check();
    await picker.getByRole("button", { name:"使用所选身份" }).click();
    if (!sqlite) {
    await picker.getByText("来源已更新，请重选").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", {name:"继续处理「同名角色」的来源"}).click();
    await picker.getByText("来源已更新，请重选").waitFor();
    assert.ok(await picker.getByRole("radio").nth(1).isChecked());
    await picker.getByRole("button", {name:"刷新候选"}).click();
    assert.equal(await picker.getByRole("radio", {checked:true}).count(),0);
    await picker.getByRole("radio").nth(1).check();
    await picker.getByRole("button", { name:"使用所选身份" }).click();
    await picker.getByRole("button",{name:"核对原操作"}).waitFor();
    assert.equal(dropped, true);
    assert.equal(await picker.getByRole("radio").nth(0).isDisabled(), true, "unknown commit must not switch identities");
    await picker.getByRole("button", { name:"核对原操作" }).click();
    }
    await status.getByText(/已新增 2 项设定/).waitFor();
    assert.equal(submits.length,4,"choice and receipt check must not run the extractor twice");
    assert.equal(writes.length,sqlite ? 4 : 5,"one initial rejection, one selected submit, one subsequent independent item");
    const orig = writes[1], selected = writes[sqlite ? 2 : 3];
    assert.notEqual(orig.operationId,selected.operationId);
    assert.equal(orig.expectedRevision,selected.expectedRevision);
    assert.equal(selected.ops.length,1); assert.equal(selected.ops[0].assetPlan.description,"保留原始描述");
    assert.deepEqual(selected.ops[0].sourceSelection,sqlite ? { identityRevision:sqliteChoice.identityRevision,sourceRevision:sqliteChoice.sourceRevision } : { identityRevision:4,sourceRevision:13 });
    assert.equal(selected.ops[0].assetPlan.sharedSource.sourceNodeId,"node-asset-b");
    await page.reload({waitUntil:"domcontentloaded"});
    if (mobile) await page.locator("[data-asset-tools-toggle]").click();
    await episode.waitFor(); assert.equal(writes.length,sqlite ? 4 : 5,"reload must never replay the original failure");
    assert.deepEqual(pageErrors,[]);
    if (sqlite) {
        assert.equal(sqliteReads,1, "real operation receipt, no duplicate writes");
        await closeFixture(); backendBase=await startFixture();
        const stored=await (await fetch(backendBase+"/drama/episodes/ep1/production")).json();
        const source=stored.production.draft.director.source;
        const linked=source.asset_plan.filter(p=>p.sharedSource);
        assert.equal(linked.length,1);
        assert.deepEqual(linked[0].sharedSource,{dramaId:"demo",sourceProjectId:"shared",sourceNodeId:"node-asset-b",assetId:"asset-b"});
        assert.ok(source.character_registry.some(row=>row.id===selected.ops[0].registryEntity.id));
        console.log("PASS actual SQLite after restart: one shared source, exact original character ID, authority receipt restored lost HTTP response");
    }
    console.log("PASS Studio source selection: original receipt verified, next independent item registered; no model replay");

    if (!sqlite && !process.argv.includes("--source-only")) {
    // Hold the real episode-list response while changing view. Releasing it is
    // a deterministic version of the initial-navigation race, not a sleep.
    multiple = true;
    let releaseEpisodes;
    episodeGate = { promise: new Promise(resolve => { releaseEpisodes = resolve; }) };
    await page.goto(origin + entry + "?dramaId=demo", {waitUntil:"domcontentloaded"});
    const assets = page.getByRole("button", {name:"项目资产", exact:true});
    const settings = page.getByRole("button", {name:"设置", exact:true});
    const studio = page.getByRole("button", {name:"制作", exact:true});
    await assets.click();
    await settings.click();
    await assets.click();
    // React Router commits navigation asynchronously. Keep the delayed episode response
    // blocked until this last navigation actually commits, then verify it survives release.
    await page.waitForURL(url => url.searchParams.get("studioTab") === "assets", {timeout:10000});
    assert.equal(new URL(page.url()).searchParams.get("studioTab"),"assets");
    releaseEpisodes(); episodeGate = undefined;
    await page.waitForFunction(() => new URL(location.href).searchParams.get("episodeId") === "ep2");
    assert.equal(new URL(page.url()).searchParams.get("studioTab"),"assets");
    await episode.waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="提取设定的剧集"]')?.value === "ep2");
    assert.equal(await episode.inputValue(),"ep2");
    await settings.click();
    await page.waitForURL(url => url.searchParams.get("studioTab") === "settings");
    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("studioTab") === "assets");
    assert.equal(new URL(page.url()).searchParams.get("episodeId"),"ep2");
    await page.goForward();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("studioTab") === "settings");
    assert.equal(new URL(page.url()).searchParams.get("episodeId"),"ep2");
    await studio.click();
    const secondEpisode = page.locator("#studio-episodes").getByRole("button", {name:/第二集/});
    const firstEpisode = page.locator("#studio-episodes").getByRole("button", {name:/第一集/});
    await firstEpisode.click();
    // The test starts on ep2; observe ep1 first so a wait for ep2 cannot pass
    // against the old route before either click has committed.
    await page.waitForURL(url => url.searchParams.get("episodeId") === "ep1");
    await secondEpisode.click();
    await page.waitForURL(url => url.searchParams.get("episodeId") === "ep2");
    await page.waitForFunction(() => document.querySelector("#studio-episodes [aria-current=true]")?.textContent?.includes("第二集"));
    // Episode navigation from the Studio keyboard shortcut is an actual user action;
    // switching tabs immediately afterwards must not change its target.
    await page.keyboard.press("[");
    await assets.click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("episodeId") === "ep1");
    assert.equal(new URL(page.url()).searchParams.get("studioTab"),"assets");
    await episode.waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="提取设定的剧集"]')?.value === "ep1");
    assert.equal(await episode.inputValue(),"ep1");
    await page.reload();
    await episode.waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="提取设定的剧集"]')?.value === "ep1");
    assert.equal(new URL(page.url()).searchParams.get("studioTab"),"assets");
    assert.equal(submits.length,4,"navigation, back/forward and reload never generate");
    assert.equal(writes.length,5);
    assert.deepEqual(pageErrors,[]);
    console.log("PASS Studio navigation: delayed episode read, rapid tab changes, explicit episode, back/forward and reload");
    }
    }
} finally {
    await browser?.close();
    await closeFixture();
    if (sqliteDir) await fs.rm(sqliteDir,{recursive:true,force:true});
    await server.close();
}

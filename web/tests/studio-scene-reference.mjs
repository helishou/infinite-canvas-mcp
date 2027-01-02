import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const server=await createServer({root:path.resolve(import.meta.dirname,".."),server:{port:0,host:"127.0.0.1",hmr:false},optimizeDeps:{entries:["tests/studio-refresh.html"]}});
await server.listen();
const origin="http://127.0.0.1:"+server.httpServer.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
try {
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const source={version:2,prompt_assembly:{version:2},ledger:{contract_version:2,facts:[],timelines:[],initial:[],events:[],requirements:[],coverage:[]},
        scene_registry:[{id:"A",name:"竹林"},{id:"B",name:"庭院"}],script_scenes:[{id:"occ",scene_id:"A",scene_name:"第一场",text:"原文",beat_ids:[]}],
        subject_registry:[],asset_plan:[{id:"asset-A",entity_id:"A",kind:"scene",asset_name:"竹林"},{id:"asset-B",entity_id:"B",kind:"scene",asset_name:"庭院"}],
        shots:[{id:"S1",scene_id:"A",source_scene_id:"occ",duration_frames:120,timeline_id:"main",story_order:0,visual:"吹风"},
            {id:"S2",scene_id:"A",source_scene_id:"occ",duration_frames:120,timeline_id:"main",story_order:1,visual:"看向远处"}],
        segments:[{id:"clip",shot_ids:["S1","S2"],mode:"Ref2VA"}]};
    const director={source,shotInputs:{S1:{sceneAssetId:"asset-A"},S2:{sceneAssetId:"asset-A"}},assets:{}};
    let revision=1;
    const edits=[],generations=[];
    const production=()=>({episodeId:"ep0",revision,draft:{director}});
    const canvas={id:"canvas",revision:1,nodes:[...["A","B"].map(id=>({id:"node-"+id,type:"scene",title:id,metadata:{productionAssetId:"asset-"+id,sceneImage:{storageKey:"image:"+id},storageKey:"image:"+id}})),{id:"h3",type:"minimax-h3:video",metadata:{segments:[{id:"physical",status:"idle",duration:10,productionClipProjection:{targetId:"clip"},sourceShotId:"S1~S2",prompt:"原提示词"}]}}]};
    await page.routeWebSocket("**/*",ws=>ws.close());
    await page.route("**/*",async route=>{
        const req=route.request(),url=new URL(req.url()), p=url.pathname;
        if(url.origin===origin&&req.method()==="GET"&&!/^\/(api|agent|media|events|camera-library)\b/.test(p))return route.continue();
        if(p.startsWith("/media/"))return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect width="30" height="30" fill="#445566"/></svg>'});
        if(p.endsWith("/production/ops")&&req.method()==="POST"){
            const b=req.postDataJSON(),op=b.ops[0];assert.equal(b.expectedRevision,revision);assert.equal(b.editOnly,true);assert.equal(op.type,"set_segment_scene_reference");edits.push(op);
            for(const id of op.shotIds)director.shotInputs[id].sceneAssetId=op.assetId;revision++;return route.fulfill({json:{ok:true,production:production()}});
        }
        if(p.includes("/generate"))generations.push(p);
        const data={ok:true,projects:[],assets:[],tasks:[],versions:[],folders:[{id:"demo",name:"场景测试",isDrama:true,createdAt:"2026-01-01"}],lease:{active:true,owned:true,expiresAt:Date.now()+60000}};
        if(p==="/drama/projects/demo/episodes")data.episodes=[{id:"ep0",canvasId:"canvas",episodeNumber:1,title:"第一集",fullPlot:"原文"}];
        if(p.endsWith("/production"))data.production=production();
        if(p==="/drama/episodes/ep0"||p==="/canvas/projects/canvas"){data.canvas=canvas;data.project=canvas;}
        return route.fulfill({json:data});
    });
    await page.goto(origin+"/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=dark");
    await page.locator('[data-studio-panel="script"]').waitFor({timeout:180000});
    await page.getByRole("button",{name:"分镜",exact:true}).click({timeout:90000});
    await page.locator("[data-studio-open-segment-title]").first().click();
    // Ant Design retains the preceding dropdown during its exit animation.
    // Follow the active combobox's accessibility relationship, not every
    // option in the document; both controls intentionally offer the same scenes.
    async function chooseScene(control, name) {
        await control.click();
        await control.and(page.locator('[aria-expanded="true"]')).waitFor({state:"visible"});
        const listId=await control.getAttribute("aria-controls");
        assert.ok(listId,"Open scene picker must identify its own listbox");
        await page.locator(`[id=${JSON.stringify(listId)}]`).getByRole("option",{name,exact:true}).click();
        await control.and(page.locator('[aria-expanded="false"]')).waitFor({state:"visible"});
    }
    const shot=page.locator('[data-studio-scene-reference="S1"]');
    await chooseScene(shot.getByRole("combobox",{name:"换本镜场景"}),"庭院");
    await page.waitForFunction(()=>document.querySelector('[data-studio-shot-id="S1"] [data-studio-shot-card-fields]')?.textContent.includes("庭院"));
    assert.deepEqual(edits[0].shotIds,["S1"]);
    assert.equal(director.shotInputs.S2.sceneAssetId,"asset-A");
    const clip=page.locator('[data-studio-scene-reference="segment"]');
    await chooseScene(clip.getByRole("combobox",{name:"换整段场景"}),"庭院");
    await page.waitForFunction(()=>document.querySelector('[data-studio-shot-id="S2"] [data-studio-shot-card-fields]')?.textContent.includes("庭院"));
    assert.deepEqual(edits[1].shotIds,["S1","S2"]);
    assert.equal(edits.length,2);assert.equal(generations.length,0);
    console.log("PASS Studio single-shot and entire-clip scene picker, visible updated scene label, two scoped saves, zero generation");
} finally {await browser.close();await server.close();}

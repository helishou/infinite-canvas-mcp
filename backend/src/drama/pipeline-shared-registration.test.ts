import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { resolveExactSharedIdentity } from "./shared-identity.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { registerAssetLibraryHttpRoutes } from "../server/asset-library-http-routes.js";

test("fresh scene, prop and character can be created on one shared canvas, adopted by two episodes, and audited read-only", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-coverage-"));
    const db = new BackendDatabase(path.join(dir, "runtime.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "测试", isDrama: true, createdAt: new Date().toISOString() });
    const shared = ensureProductionCanvas(db, "shared-assets", "drama").project.id;
    const episode = new EpisodeProductionService(db, undefined, dir);
    const canvas = new EpisodeProductionService(db, undefined, dir, true);
    for (const [i, id] of ["ep1", "ep2"].entries()) {
        db.upsertDramaEpisode({ id, dramaId: "drama", episodeNumber: i + 1, title: id, synopsis: "卫生室、医生和病历本" });
        ensureProductionCanvas(db, "episode", id);
        await episode.edit(id, { expectedRevision: 0, operationId: "brief-"+id, ops: [{type:"set_director_brief",brief:"测试"}] });
    }
    const app=express(); app.use(express.json());
    registerAssetLibraryHttpRoutes(app,{db,stores:createStores(db),events:new BackendEventBus()});
    app.post("/drama/projects/:id/asset-canvas/ensure",(req,res)=>res.json(ensureProductionCanvas(db,"shared-assets",req.params.id)));
    registerDramaProductionRoutes(app,episode); registerDramaProductionRoutes(app,canvas,undefined,"/canvas/projects/:episodeId/production");
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    t.after(async()=>{ server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r())); db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
    const base="http://127.0.0.1:"+(server.address() as any).port;
    const store = new PipelineStore(path.join(dir,"runtime.sqlite"));
    const pipeline = new DramaPipeline({store,baseUrl:base,token:"test"});
    t.after(()=>{pipeline.stop(); store.close();});
    const post=async(url:string,body:any)=>{const res=await fetch(base+url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
        const data=await res.json() as any; assert.equal(res.status,200,JSON.stringify(data)); return data;};
    for (const [kind, name] of [["scene","卫生室"],["prop","病历本"],["character","医生"]] as const) {
        const id="canonical-"+kind, entityId="entity-"+kind;
        const op:any={type:"create_manual_director_asset",assetPlan:{id,kind,asset_name:name,version:"v1",description:name,purpose:name,depends_on:[],status:"planned",canvas_scope:"shared",...(kind!=="prop"?{entity_id:entityId}:{})},
            assetCard:{id,asset_id:id,asset_kind:kind,asset_version:"v1",prompt:name,references:[]},...(kind!=="prop"?{registryKind:kind,registryEntity:{id:entityId,name}}:{})};
        // The actual scheduler helper performs both HTTP writes and returns an exact tuple.
        const sharedOp = await (pipeline as any).registerNewSharedAsset("drama","ep1",op);
        const proof=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:shared},kind,assetId:id});
        assert.equal(proof.status,"resolved",JSON.stringify(proof)); if(proof.status!=="resolved") throw new Error("no proof");
        assert.deepEqual(sharedOp.assetPlan.sharedSource,proof.canonical);
        for(const e of ["ep1","ep2"]) {
            const reuse=await (pipeline as any).registerNewSharedAsset("drama",e,op);
            assert.deepEqual(reuse.assetPlan.sharedSource,proof.canonical);
            await post("/drama/episodes/"+e+"/production/ops",{operationId:"adopt-"+id+"-"+e,expectedRevision:episode.get(e).revision,ops:[reuse]});
        }
    }
    // Existing entity with no card is attached without replacing the registry row.
    const ep2 = episode.get("ep2");
    const director=structuredClone(ep2.draft.director!) as any;
    director.source.scene_registry.push({id:"existing-space",name:"村委会",description:"用户已写的陈设"});
    await post("/drama/episodes/ep2/production/ops",{operationId:"existing-space-seed",expectedRevision:ep2.revision,ops:[{type:"set_director_production",director}]});
    const existing = {type:"create_manual_director_asset",attachExistingEntity:true,assetPlan:{id:"shared-office",kind:"scene",asset_name:"村委会",entity_id:"existing-space",version:"v1",description:"办公室",purpose:"办公室",depends_on:[],status:"planned"},assetCard:{id:"shared-office",asset_id:"shared-office",asset_kind:"scene",asset_version:"v1",prompt:"办公室",references:[]},registryKind:"scene",registryEntity:{id:"existing-space",name:"村委会",description:"不得覆盖"}};
    const linked=await (pipeline as any).registerNewSharedAsset("drama","ep2",existing);
    await post("/drama/episodes/ep2/production/ops",{operationId:"attach-office",expectedRevision:episode.get("ep2").revision,ops:[linked]});
    assert.equal((episode.get("ep2").draft.director!.source.scene_registry as any[]).find(r=>r.id==="existing-space").description,"用户已写的陈设");
    await assert.rejects(()=>(pipeline as any).registerNewSharedAsset("drama","ep1",{...existing,assetPlan:{...existing.assetPlan,id:"different-office"},assetCard:{...existing.assetCard,id:"different-office",asset_id:"different-office"}}),/SHARED_SOURCE_AMBIGUOUS/);
    // A formal plan with no card is repaired by the same patch API, without generating media.
    const ep1 = episode.get("ep1"), missingCard = structuredClone(ep1.draft.director!) as any;
    missingCard.source.asset_cards=missingCard.source.asset_cards.filter((c:any)=>c.id!=="canonical-prop");
    await post("/drama/episodes/ep1/production/ops",{operationId:"remove-card-only",expectedRevision:ep1.revision,ops:[{type:"set_director_production",director:missingCard}]});
    assert.equal(await (pipeline as any).extractLateAssets("ep1","drama"),1);
    const card=(episode.get("ep1").draft.director!.source.asset_cards as any[]).find(c=>c.id==="canonical-prop");
    assert.equal(card.asset_kind,"prop"); assert.equal(card.asset_id,"canonical-prop");
    // A model can select a different episode's exact canonical identity by meaning,
    // even when the episode uses a different name. No lookup is made by that name.
    db.upsertDramaEpisode({ id: "ep3", dramaId: "drama", episodeNumber: 3, title:"第三集", synopsis:"诊疗室里，医生整理诊疗记录" });
    ensureProductionCanvas(db,"episode","ep3");
    await episode.edit("ep3", {expectedRevision:0,operationId:"brief-ep3",ops:[{type:"set_director_brief",brief:"第三集"}]});
    const receipt = await (pipeline as any).request("GET","/drama/projects/drama/production/asset-coverage?catalogOnly=true");
    const catalog = receipt.coverage.catalog;
    const jobId="extract-ep3";
    store.enqueue({id:jobId,dramaId:"drama",episodeId:"ep3",kind:"assets",stage:"assets",priority:0,dedupeKey:jobId,label:"test",payload:{}});
    let textCalls=0;
    (pipeline as any).generateText=async (prompt:string)=>{
        textCalls++; assert.match(prompt,/canonical-scene/);
        return JSON.stringify({characters:[],props:[],scenes:[{name:"诊疗室",appearance:"白墙",identityEvidence:"同一卫生室",identityDecision:"reuse",sharedAssetId:"canonical-scene"}]});
    };
    const input={chapterTitle:"第三集",synopsis:"诊疗室里进行检查"};
    const extracted=await (pipeline as any).sharedExtraction("drama",input,jobId);
    const recovered=await (pipeline as any).sharedExtraction("drama",input,jobId);
    assert.deepEqual(recovered.assets,extracted.assets); assert.equal(textCalls,1);
    assert.equal(store.jobPayload(store.job(jobId)!).sharedAssetExtraction instanceof Object,true);
    const reused = {kind:"scene",name:"诊疗室",appearance:"错误的模型描述不应修改共享源",sharedAssetId:"canonical-scene",identityEvidence:"同一卫生室"};
    const semanticOp= (pipeline as any).sharedExtractionOp("drama","ep3",reused,catalog);
    const linkedExact=await (pipeline as any).registerNewSharedAsset("drama","ep3",semanticOp);
    assert.equal(linkedExact.assetPlan.sharedSource.assetId,"canonical-scene");
    assert.equal(linkedExact.assetPlan.asset_name,"诊疗室");
    assert.equal("selectedSharedCandidate" in linkedExact,false);
    assert.deepEqual(linkedExact.sourceSelection,{identityRevision:semanticOp.selectedSharedCandidate.identityRevision,sourceRevision:semanticOp.selectedSharedCandidate.sourceRevision});
    await post("/drama/episodes/ep3/production/ops",{operationId:"semantic-reuse",expectedRevision:episode.get("ep3").revision,ops:[linkedExact]});
    const stale = {...semanticOp,selectedSharedCandidate:{...semanticOp.selectedSharedCandidate,sourceRevision:-1}};
    await assert.rejects(()=>(pipeline as any).registerNewSharedAsset("drama","ep3",stale),/SHARED_SOURCE_CONFLICT/);
    assert.equal((episode.get("ep3").draft.director!.source.asset_plan as any[])[0].sharedSource.assetId,"canonical-scene");
    const media=await (pipeline as any).request("GET","/drama/episodes/ep3/production/shared-reference-media");
    assert.deepEqual(media.media,[{assetId:"canonical-scene",storageKey:"",status:"resolved"}]);
    const lookup=await (pipeline as any).sharedAssetStorageMap("drama","ep3",episode.get("ep3").draft.director!.source);
    assert.equal(lookup.get("canonical-scene"),"");

    const before=db.db.prepare("SELECT * FROM episode_productions ORDER BY episode_id").all();
    const auditResponse=await fetch(base+"/drama/projects/drama/production/asset-migration-audit");
    assert.equal(auditResponse.status,200);
    const audit=await auditResponse.json() as any;
    assert.equal(audit.audit.readOnly,true);
    assert.equal(audit.audit.episodes.length,3);

    const response=await fetch(base+"/drama/projects/drama/production/asset-coverage");
    assert.equal(response.status,200); const value=await response.json() as any;
    assert.equal(value.coverage.catalog.length,4);
    assert.equal(value.coverage.episodes.length,3);
    for(const [i,e] of value.coverage.episodes.entries()) assert.deepEqual(e.counts,i<2?{character:1,scene:1+i,prop:1,registered:3+i,shared:3+i,unresolved:0}:{character:0,scene:1,prop:0,registered:1,shared:1,unresolved:0});
    assert.deepEqual(db.db.prepare("SELECT * FROM episode_productions ORDER BY episode_id").all(),before);
    assert.equal((db.getCanvasProject(shared)!.nodes as any[]).filter(n=>["character","scene","prop"].includes(n.type)).length,4);
    const voiceOnly={source:{character_registry:[{id:"voice",name:"广播员"}],
        shots:[{id:"shot",offscreen_character_ids:["voice"],dialogues:[{speaker:"广播员",text:"请注意"}]}]}};
    const originalGet=(pipeline as any).getProduction;
    (pipeline as any).getProduction=async()=>({production:{revision:1,draft:{director:voiceOnly}}});
    const originalRequest=(pipeline as any).request;
    (pipeline as any).request=async(method:string,url:string,body:any)=>url==="/drama/episodes/ep3"
        ? {episode:{id:"ep3",synopsis:"广播员发声"},canvas:{id:"ep3"}} : originalRequest.call(pipeline,method,url,body);
    const result=await (pipeline as any).runAssets("ep3","drama");
    assert.equal(result.total,0); assert.equal(textCalls,1,"voice-only stage must not request extraction");
    // A registered voice-only actor is equally non-visual, even if it has an existing plan/card.
    const voicePlan={...voiceOnly,source:{...voiceOnly.source,asset_plan:[{id:"voice-asset",kind:"character",entity_id:"voice",asset_name:"广播员"}],asset_cards:[{id:"voice-asset",asset_kind:"character"}]}};
    (pipeline as any).getProduction=async()=>({production:{revision:1,draft:{director:voicePlan}}});
    (pipeline as any).segmentQueueReader={versionedReview:true};
    const voiceResult=await (pipeline as any).runAssets("ep3","drama");
    assert.equal(voiceResult.total,0); assert.equal(textCalls,1,"registered voice-only stage must not request extraction or images");
    (pipeline as any).request=originalRequest; (pipeline as any).getProduction=originalGet;

});

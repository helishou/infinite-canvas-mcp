import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { entityNodeId } from "./entity-nodes.js";
import { once } from "node:events";
import express from "express";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { resolveExactSharedIdentity } from "./shared-identity.js";
import { sourceOf } from "../canvas/drama-asset-library.js";
import { DramaPipeline, storyboardLookAssets, registerStoryboardSubjects } from "./pipeline.js";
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
        if (kind !== "prop") {
            const sharedPlan = (canvas.get(shared).draft.director!.source.asset_plan as any[]).find(p => p.id === id);
            assert.notEqual(sharedPlan.entity_id, entityId, "shared registry ownership must not copy local episode IDs");
            assert.equal(sharedOp.assetPlan.entity_id, entityId);
        }
        for(const e of ["ep1","ep2"]) {
            const reuse=await (pipeline as any).registerNewSharedAsset("drama",e,op);
            assert.deepEqual(reuse.assetPlan.sharedSource,proof.canonical);
            await post("/drama/episodes/"+e+"/production/ops",{operationId:"adopt-"+id+"-"+e,expectedRevision:episode.get(e).revision,ops:[reuse]});
        }
    }
    // A legacy, already-verified historical physical alias can retain the same
    // formal binding as the current shared node. A subsequent unrelated registration
    // must not re-elect this immutable historical address as another current source.
    const currentHero = (canvas.get(shared).draft.director!.source.asset_plan as any[]).find(p => p.id === "canonical-character");
    const authority = sourceOf(db.getAssetRecord("canonical-character"))!;
    const currentNode = (db.getCanvasProject(shared)!.nodes as any[]).find(n => n.id === authority.sourceNodeId);
    db.applyCanvasProjectOperations(shared, undefined, [{type:"add_node",id:"historical-projection",nodeType:"character",title:"医生旧图",
        position:{x:4800,y:400},metadata:{productionEntity:currentNode.metadata.productionEntity,directorNodeRole:"projection",characterDescription:"旧造型"}}],{runtimeWrite:true});
    db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','node',?,'historical-projection','canonical-character','fixture proof')").run(shared);
    const beforeHistorical = db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id='historical-projection'").get(shared);
    // Existing entity with no card is attached without replacing the registry row.
    const ep2 = episode.get("ep2");
    const director=structuredClone(ep2.draft.director!) as any;
    director.source.scene_registry.push({id:"existing-space",name:"村委会",description:"用户已写的陈设"});
    await post("/drama/episodes/ep2/production/ops",{operationId:"existing-space-seed",expectedRevision:ep2.revision,ops:[{type:"set_director_production",director}]});
    const existing = {type:"create_manual_director_asset",attachExistingEntity:true,assetPlan:{id:"shared-office",kind:"scene",asset_name:"村委会",entity_id:"existing-space",version:"v1",description:"办公室",purpose:"办公室",depends_on:[],status:"planned"},assetCard:{id:"shared-office",asset_id:"shared-office",asset_kind:"scene",asset_version:"v1",prompt:"办公室",references:[]},registryKind:"scene",registryEntity:{id:"existing-space",name:"村委会",description:"不得覆盖"}};
    const linked=await (pipeline as any).registerNewSharedAsset("drama","ep2",existing);
    assert.deepEqual(db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id='historical-projection'").get(shared),beforeHistorical);
    assert.equal(canvas.layoutPlan(shared)!.units.find(u=>u.id==="entity:character:"+currentHero.entity_id)!.members[0].nodeId,authority.sourceNodeId);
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
    // A partial registration can expand the catalogue before the second attempt.
    // Its successful model receipt must survive that change.
    const partialSource=db.upsertAsset({id:"partial-new-prop",kind:"prop",dramaId:"drama",title:"部分已登记道具",data:{},metadata:{},coverUrl:"",tags:[],folderId:null,note:null,source:"studio",createdAt:"now",updatedAt:"now"});
    const recovered=await (pipeline as any).sharedExtraction("drama",input,jobId);
    assert.deepEqual(recovered.assets,extracted.assets); assert.equal(textCalls,1);
    assert.deepEqual(recovered.catalog,JSON.parse(JSON.stringify(extracted.catalog)));
    assert.ok(!recovered.catalog.some((c:any)=>c.assetId===partialSource.id));
    assert.equal(store.jobPayload(store.job(jobId)!).sharedAssetExtraction instanceof Object,true);
    // A historical receipt without its original catalogue cannot prove a
    // changed request. Keep its paid text and report the blocker, never silently
    // issue another generation.
    const stableReceipt=store.jobPayload(store.job(jobId)!).sharedAssetExtraction as any;
    const legacyReceipt={hash:stableReceipt.hash,raw:stableReceipt.raw};
    store.setJobRecovery(jobId,{sharedAssetExtraction:legacyReceipt});
    await assert.rejects(()=>(pipeline as any).sharedExtraction("drama",input,jobId),/ASSET_EXTRACT_RECEIPT_REVIEW_REQUIRED/);
    assert.equal(textCalls,1);
    assert.deepEqual(store.jobPayload(store.job(jobId)!).sharedAssetExtraction,legacyReceipt);
    store.setJobRecovery(jobId,{sharedAssetExtraction:stableReceipt});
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
    // Redraft reads exact shared source via the real endpoint, not a cached
    // local projection or name. A missing file must not resurrect cached media.
    const ep3Source=episode.get("ep3").draft.director!.source;
    const resolveLooks=()=>storyboardLookAssets(ep3Source,"ep3","",{"canonical-scene":{nodeId:"stale-projection",storageKey:"image:cached"}},
        (method,url)=>(pipeline as any).request(method,url));
    assert.deepEqual(await resolveLooks(),{});
    const physical=linkedExact.assetPlan.sharedSource;
    const key="image:shared-scene", filePath=path.join(dir,"scene-source.png"), bytes=Buffer.from("shared scene bytes");
    fs.writeFileSync(filePath,bytes);
    db.upsertMediaFile({storageKey:key,filePath,bytes:bytes.length,mimeType:"image/png",width:8,height:8,durationMs:null,createdAt:"now"});
    db.applyCanvasProjectOperations(shared,undefined,[{type:"update_node",id:physical.sourceNodeId,
        metadata:{sceneImage:{storageKey:key},storageKey:key}}],{runtimeWrite:true});
    const looks=await resolveLooks();
    assert.deepEqual(looks,{"canonical-scene":{projectId:shared,nodeId:physical.sourceNodeId}});
    const sceneId=(ep3Source.asset_plan as any[])[0].entity_id;
    const ops=[{type:"replace_director_scene_storyboard",shots:[{id:"scene-shot",scene_id:sceneId}],shotInputs:{}}];
    const subjects=registerStoryboardSubjects(ep3Source,ops,"ep3","",looks);
    assert.deepEqual(subjects.find(subject=>subject.id===sceneId)?.pictureBindings[0]?.sourceNode,{projectId:shared,nodeId:physical.sourceNodeId});
    assert.deepEqual((ops[0].shots[0] as any).subject_usages[0].referencePurpose,["environment"]);
    const episodeCanvas=db.getDramaEpisode("ep3")!.canvasId!;
    const projected=(db.getCanvasProject(episodeCanvas)!.nodes as any[]).find(n=>n.type==="scene" && n.metadata?.sharedAssetReference?.assetId===physical.assetId);
    assert.ok(projected);
    const localLooks=await storyboardLookAssets(ep3Source,"ep3",episodeCanvas,{}, async(method,url)=>{
        if(url.startsWith("/canvas/projects/")) return {project:db.getCanvasProject(episodeCanvas)};
        return (pipeline as any).request(method,url);
    });
    assert.deepEqual(localLooks,{"canonical-scene":{nodeId:projected.id}});
    await assert.rejects(()=>storyboardLookAssets(ep3Source,"ep3","",{},async()=>{throw new Error("HTTP 503");}),/503/);

    fs.unlinkSync(filePath);
    assert.deepEqual(await resolveLooks(),{});


    const before=db.db.prepare("SELECT * FROM episode_productions ORDER BY episode_id").all();
    const auditResponse=await fetch(base+"/drama/projects/drama/production/asset-migration-audit");
    assert.equal(auditResponse.status,200);
    const audit=await auditResponse.json() as any;
    assert.equal(audit.audit.readOnly,true);
    assert.equal(audit.audit.episodes.length,3);

    const response=await fetch(base+"/drama/projects/drama/production/asset-coverage");
    assert.equal(response.status,200); const value=await response.json() as any;
    assert.equal(value.coverage.catalog.length,5);
    assert.equal(value.coverage.episodes.length,3);
    for(const [i,e] of value.coverage.episodes.entries()) assert.deepEqual(e.counts,i<2?{character:1,scene:1+i,prop:1,registered:3+i,shared:3+i,unresolved:0}:{character:0,scene:1,prop:0,registered:1,shared:1,unresolved:0});
    assert.deepEqual(db.db.prepare("SELECT * FROM episode_productions ORDER BY episode_id").all(),before);
    assert.equal((db.getCanvasProject(shared)!.nodes as any[]).filter(n=>["character","scene","prop"].includes(n.type)&&!n.metadata?.sharedAssetHistoricalAlias).length,5);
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

    // A preexisting canonical source with a different formal entity ID is reused,
    // and the existing episode's local registry proposal remains local.
    const oldSource = sourceOf(db.upsertAsset({id:"legacy-formal-scene",kind:"scene",dramaId:"drama",title:"旧正式场景",data:{name:"旧正式场景",description:"原始描述"},metadata:{},coverUrl:"",tags:[],folderId:null,note:null,source:"studio",createdAt:"now",updatedAt:"now"}))!;
    db.applyCanvasProjectOperations(shared,undefined,[{type:"update_node",id:oldSource.sourceNodeId,metadata:{productionEntity:{ownerKind:"canvas",ownerId:shared,kind:"scene",entityId:"LEGACY_SCENE"}}}],{runtimeWrite:true});
    const legacyOp={...existing,attachExistingEntity:undefined,assetPlan:{...existing.assetPlan,id:"legacy-formal-scene",asset_name:"旧正式场景",entity_id:"proposed-local"},assetCard:{...existing.assetCard,id:"legacy-formal-scene",asset_id:"legacy-formal-scene"},registryEntity:{id:"proposed-local",name:"旧正式场景",description:"原始描述"}};
    const legacyLinked=await (pipeline as any).registerNewSharedAsset("drama","ep3",legacyOp);
    assert.equal(legacyLinked.assetPlan.entity_id,"proposed-local");
    assert.equal((canvas.get(shared).draft.director!.source.asset_plan as any[]).find(p=>p.id==="legacy-formal-scene").entity_id,"LEGACY_SCENE");
    assert.equal(canvas.layoutPlan(shared)!.units.find(u=>u.id==="entity:scene:LEGACY_SCENE")!.members[0].nodeId,oldSource.sourceNodeId);
    await post("/drama/episodes/ep3/production/ops",{operationId:"legacy-source-adopt",expectedRevision:episode.get("ep3").revision,ops:[legacyLinked]});

    // Same stable asset + generated formal placeholder, mimicking a legacy
    // library source and its empty production projection (F12).
    const generated=entityNodeId({kind:"canvas",id:shared},"character",currentHero.entity_id);
    const derivedId="shared-"+createHash("sha256").update("drama\0"+generated).digest("hex").slice(0,24);
    const binding={ownerKind:"canvas",ownerId:shared,kind:"character",entityId:currentHero.entity_id};
    db.applyCanvasProjectOperations(shared,undefined,[{type:"add_node",id:generated,nodeType:"character",title:"医生",
        metadata:{productionEntity:binding,productionAssetId:"canonical-character",productionLayoutUnitId:"entity:character:"+currentHero.entity_id,directorNodeRole:"projection"}}],{runtimeWrite:true});
    db.upsertAssetRecord({id:derivedId,kind:"character",title:"医生",coverUrl:"",tags:[],folderId:null,note:null,dramaId:"drama",source:"production-shared",data:{},
        metadata:{projectId:shared,nodeId:generated,sharedAssetSource:{dramaId:"drama",sourceProjectId:shared,sourceNodeId:generated,assetId:derivedId}},createdAt:"now",updatedAt:"now"});
    // An independent edit on exactly the same deterministic address is not
    // an empty placeholder and must not be collapsed.
    db.applyCanvasProjectOperations(shared,undefined,[{type:"update_node",id:generated,metadata:{characterDescription:"用户独立修改的造型"}}],{runtimeWrite:true});
    const editedBefore=canvas.get(shared);
    const editedRaw=db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(shared,generated);
    const editedResponse=await fetch(base+"/canvas/projects/"+shared+"/production/ops",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({expectedRevision:editedBefore.revision,operationId:"f12-edited-conflict",ops:[{type:"patch_director_source",entity:"environment",id:"LEGACY_SCENE",patch:{description:"测试失败回滚"}}]})});
    assert.equal(editedResponse.status,400);
    assert.equal((await editedResponse.json() as any).code,"SHARED_SOURCE_CONFLICT");
    assert.deepEqual(db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(shared,generated),editedRaw);
    assert.equal(canvas.get(shared).revision,editedBefore.revision);
    assert.ok(!db.db.prepare("SELECT 1 FROM shared_asset_aliases WHERE alias_id=?").get(generated));
    // Restore that fixture to its unedited empty state; the actual user node
    // would require explicit owner review before any such edit.
    db.applyCanvasProjectOperations(shared,undefined,[{type:"update_node",id:generated,metadata:{characterDescription:""}}],{runtimeWrite:true});
    const rawProjection=db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(shared,generated);
    const beforeAlias=db.getCanvasProject(shared);
    assert.ok(!(beforeAlias!.nodes as any[]).find(n=>n.id===generated).metadata.sharedAssetHistoricalAlias);
    const writeBefore=canvas.get(shared);
    await post("/canvas/projects/"+shared+"/production/ops",{expectedRevision:writeBefore.revision,operationId:"f12-reconcile-empty",
        ops:[{type:"patch_director_source",entity:"environment",id:"LEGACY_SCENE",patch:{description:"更新无关场景"}}]});
    assert.equal(canvas.layoutPlan(shared)!.units.find(u=>u.id==="entity:character:"+currentHero.entity_id)!.members[0].nodeId,authority.sourceNodeId);
    assert.deepEqual(db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(shared,generated),rawProjection);
    const repaired=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:shared},kind:"character",sourceProjectId:shared,sourceNodeId:generated,assetId:derivedId});
    assert.equal(repaired.status,"resolved");
    if(repaired.status==="resolved"){assert.deepEqual(repaired.canonical,authority);assert.equal(repaired.matchedBy,"verified-alias");}
    const aliasesAfter=db.db.prepare("SELECT * FROM shared_asset_aliases WHERE alias_id IN (?,?) ORDER BY alias_type").all(generated,derivedId);
    const replay=await post("/canvas/projects/"+shared+"/production/ops",{expectedRevision:writeBefore.revision,operationId:"f12-reconcile-empty",
        ops:[{type:"patch_director_source",entity:"environment",id:"LEGACY_SCENE",patch:{description:"更新无关场景"}}]});
    assert.ok(replay.production.replayed ?? replay.replayed);
    assert.deepEqual(db.db.prepare("SELECT * FROM shared_asset_aliases WHERE alias_id IN (?,?) ORDER BY alias_type").all(generated,derivedId),aliasesAfter);
    const edits=canvas.get(shared);
    await post("/canvas/projects/"+shared+"/production/ops",{expectedRevision:edits.revision,operationId:"f12-reconcile-next",
        ops:[{type:"patch_director_source",entity:"environment",id:"LEGACY_SCENE",patch:{description:"再次更新无关场景"}}]});
    assert.deepEqual(db.db.prepare("SELECT * FROM shared_asset_aliases WHERE alias_id IN (?,?) ORDER BY alias_type").all(generated,derivedId),aliasesAfter);

    // A different unverified physical node claiming the same entity is a real
    // conflict. The layout must not guess by name, prefix or matching entity ID.
    db.applyCanvasProjectOperations(shared,undefined,[{type:"add_node",id:"unverified-conflict",nodeType:"character",title:"医生",
        metadata:{productionEntity:currentNode.metadata.productionEntity,directorNodeRole:"projection"}}],{runtimeWrite:true});
    const sharedBefore=canvas.get(shared), canvasBefore=db.getCanvasProject(shared);
    const responseConflict=await fetch(base+"/canvas/projects/"+shared+"/production/ops",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({expectedRevision:sharedBefore.revision,operationId:"conflicting-formal-source",ops:[{type:"patch_director_source",entity:"character",id:currentHero.entity_id,patch:{name:"医生新版"}}]})});
    const rejected=await responseConflict.json() as any;
    assert.equal(responseConflict.status,400,JSON.stringify(rejected));
    assert.match(rejected.error,/制作实体存在冲突/);
    assert.equal(rejected.code,"SHARED_SOURCE_CONFLICT");
    assert.deepEqual(new Set(rejected.details.nodeIds),new Set([authority.sourceNodeId,"unverified-conflict"]));
    assert.equal(canvas.get(shared).revision,sharedBefore.revision);
    assert.deepEqual(db.getCanvasProject(shared),canvasBefore);

});

// The losing HTTP backend runs in a different process. Its preflight read must
// occur before the winner commits and its authoritative check after that commit.
test("a cross-process createOnly registration rejects names and aliases without merging; exact replay and manual names remain valid", {timeout:30_000}, async t => {
    const { fork } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-registration-race-"));
    const file = path.join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive:true, force:true }); });
    db.upsertCanvasFolder({ id:"drama", name:"共享", isDrama:true, createdAt:new Date().toISOString() });
    const shared = ensureProductionCanvas(db,"shared-assets","drama").project.id;
    const { fileURLToPath } = await import("node:url");
    const sourceFile = fileURLToPath(new URL("./pipeline-shared-registration-race.fixture.ts",import.meta.url));
    const child = fork(sourceFile, [file], { execArgv:["--import","tsx"], stdio:["ignore","ignore","inherit","ipc"] });
    t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child,"exit"); } });
    const waitMessage = async () => (await once(child,"message"))[0] as Record<string,any>;
    const ready = await waitMessage();
    const base = "http://127.0.0.1:"+ready.port;
    const make = (id:string, name:string, aliases:string[] = [], source = "pipeline", kind = "character") => ({
        id, kind, dramaId:"drama", title:name, coverUrl:"", tags:[], folderId:null, note:null,
        source, metadata:{}, data:{name,aliases,description:"original"}, createdAt:"2026-01-01T00:00:00.000Z", updatedAt:"2026-01-01T00:00:00.000Z",
        createOnly:true, operationId:id+"-write",
    });
    const post = async (body:any) => {
        const res = await fetch(base+"/canvas/assets",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        return {status:res.status, body:await res.json() as any};
    };
    const write = (body:any) => {
        const {createOnly,creationIntent,operationId,...asset} = body;
        return db.upsertAsset(asset, {createOnly,creationIntent,operationId,request:body,withinTransaction:true,deferredCommits:[]});
    };
    const compete = async (winner:any, loser:any) => {
        db.db.exec("BEGIN IMMEDIATE");
        try {
            const armed = waitMessage();
            child.send({watchId:loser.id});
            assert.equal((await armed).armed,loser.id);
            const observed = waitMessage();
            const response = post(loser);
            // Child has observed an absent asset under its independent connection.
            assert.equal((await observed).preflight,loser.id);
            write(winner);
            db.db.exec("COMMIT");
            return await response;
        } catch (error) {
            if(db.db.isTransaction) db.db.exec("ROLLBACK");
            throw error;
        }
    };
    const first = make("winner","医生",["医师"]);
    const nameConflict = await compete(first,make("loser","　医生　"));
    assert.equal(nameConflict.status,409);
    assert.equal(nameConflict.body.code,"SHARED_SOURCE_AMBIGUOUS");
    assert.equal(db.getAssetRecord("loser"),null);

    const aliasConflict=await compete(make("doctor2","李医生",["Dr. Li"]),make("alias-loser","Ｄｒ． Ｌｉ"));
    assert.equal(aliasConflict.status,409);
    assert.equal(aliasConflict.body.code,"SHARED_SOURCE_AMBIGUOUS");
    assert.equal(db.getAssetRecord("alias-loser"),null);
    const sameId = {...make("same-id","护士"),creationIntent:"automatic-shared-registration"};
    const losingUpdate = {...sameId,operationId:"different-operation",data:{...sameId.data,description:"must not overwrite"}};
    const conflict=await compete(sameId,losingUpdate);
    assert.equal(conflict.status,409);
    assert.equal(conflict.body.code,"FIELD_CONFLICT");
    assert.equal(db.getAsset("same-id")?.data.description,"original");

    const sameReceipt=make("replay","院长");
    const replay=await compete(sameReceipt,sameReceipt);
    assert.equal(replay.status,201);
    assert.equal(replay.body.replayed,true);

    // Explicit independent identities, different types, and unrelated names still work.
    assert.equal((await post(make("manual","医生",[],"manual"))).status,201);
    assert.equal((await post({...make("imported","医生"),creationIntent:"manual"})).status,201);
    assert.equal(db.getAssetRecord("imported")?.source,"pipeline");
    assert.equal((await post(make("different-kind","医生",[],"pipeline","scene"))).status,201);
    assert.equal((await post(make("independent","护士长"))).status,201);
    const registered=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_identities WHERE source_drama_id=? ORDER BY canonical_asset_id").all("drama").map(r=>r.canonical_asset_id);
    const expected=["doctor2","different-kind","independent","imported","manual","replay","same-id","winner"].sort();
    assert.deepEqual(registered,[...expected]);
    assert.equal((db.getCanvasProject(shared)?.nodes || []).length,expected.length);
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM shared_library_receipts").get()?.n,expected.length);
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM shared_asset_aliases").get()?.n,0);
    // An existing evidence-backed alias ID is already owned even if its old
    // directory row is absent and the incoming name differs completely.
    db.db.prepare("INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence) VALUES(?,?,'asset','',?,?,?)")
        .run("drama","character","historic-id","winner","fixture-exact-proof");
    const historical = await post(make("historic-id","完全不同的名称"));
    assert.equal(historical.status,409);
    assert.equal(historical.body.code,"SHARED_SOURCE_CONFLICT");
    assert.equal(db.getAssetRecord("historic-id"),null);
    assert.equal(db.db.prepare("SELECT canonical_asset_id FROM shared_asset_aliases WHERE alias_id=?").get("historic-id")?.canonical_asset_id,"winner");
    assert.equal(db.getAsset("winner")?.data.name,"医生");
});

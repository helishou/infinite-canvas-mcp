import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {once} from "node:events";
import express from "express";
import {BackendDatabase} from "../db.js";
import {sourceOf} from "../canvas/drama-asset-library.js";
import {EpisodeProductionService} from "../drama/production.js";
import {directorHash,withoutDirectorProjection} from "../drama/director.js";
import {emptyEpisodeProduction} from "@basketikun/canvas-agent/drama/production-contract";
import {registerDramaProductionRoutes} from "./drama-production-routes.js";

test("formal reference audit is one read-only route, distinguishes shot environment from narrative, verifies bytes and preserves history",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"reference-audit-")),db=new BackendDatabase(path.join(tmp,"db.sqlite")),now="2026-01-01T00:00:00.000Z";
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"show",name:"Fixture",isDrama:true,createdAt:now});
    const files:Record<string,{sha256:string;path:string}>={};
    for(const [key,name,mimeType,bytes] of [
        ["image:room","room.png","image/png",Buffer.from("room-bytes")],
        ["image:room-copy","room-copy.png","image/png",Buffer.from("room-bytes")],
        ["image:old-room","old-room.png","image/png",Buffer.from("old-room-bytes")],
        ["image:actor","actor.png","image/png",Buffer.from("actor-bytes")],
        ["video:old","old.mp4","video/mp4",Buffer.from("historical-video")]
    ] as const){
        const filePath=path.join(tmp,name),sha256=createHash("sha256").update(bytes).digest("hex");fs.writeFileSync(filePath,bytes);
        db.upsertMediaFile({storageKey:key,filePath,mimeType,bytes:bytes.length,width:64,height:64,durationMs:mimeType.startsWith("video")?4000:null,createdAt:now,sha256});
        files[key]={sha256,path:filePath};
    }
    const shared=(id:string,key:string)=>sourceOf(db.upsertAsset({id,kind:"scene",title:"Room",dramaId:"show",coverUrl:"",tags:[],folderId:null,note:null,source:"studio",metadata:{},data:{name:"Room",description:"Shared room description",image:{storageKey:key,url:"/media/"+key,name:"Room",mimeType:"image/png",width:64,height:64,bytes:10}},createdAt:now,updatedAt:now}))!;
    const sharedRoom=shared("shared-room","image:room");
    const wrongShared=shared("shared-other","image:old-room");
    const subjects=[
        {id:"environment",kind:"scene",entityRef:{ownerKind:"episode",ownerId:"ep",kind:"scene",id:"room"},pictureBindings:[{id:"room-pic",assetId:"asset-room",sourceNode:{projectId:"canvas",nodeId:"room-node"},selection:{mode:"node_selection"},provides:["environment"],defaultFor:["environment"],retain:[],exclude:[],applicableState:{}}]},
        {id:"actor",kind:"character",entityRef:{ownerKind:"episode",ownerId:"ep",kind:"character",id:"actor-entity"},pictureBindings:[{id:"portrait",assetId:"asset-actor",sourceNode:{projectId:"canvas",nodeId:"actor-node"},selection:{mode:"node_selection"},provides:["identity"],defaultFor:["identity"],retain:[],exclude:[],applicableState:{}}]},
        {id:"other-actor",kind:"character",entityRef:{ownerKind:"episode",ownerId:"ep",kind:"character",id:"other-entity"},pictureBindings:[{id:"other-portrait",assetId:"asset-other",sourceNode:{projectId:"canvas",nodeId:"other-node"},selection:{mode:"node_selection"},provides:["identity"],defaultFor:["identity"],retain:[],exclude:[],applicableState:{}}]},
    ];
    const usage=(subjectId:string,presentation:string,referencePurpose:string)=>({subjectId,presentation,referencePurpose:[referencePurpose],pictureBindingMode:"default",pictureBindingIds:[],continuityFactIds:[],stateRequirements:[]});
    const source={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,background_music_enabled:false,
        ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
        script_scenes:[{id:"occurrence",scene_id:"old-room",scene_name:"A historical narrative heading",text:"Original"}],
        asset_plan:[{id:"asset-room",kind:"scene",entity_id:"room",name:"Room",description:"Shared room description",sharedSource:sharedRoom},{id:"asset-old-room",kind:"scene",entity_id:"old-room",name:"Old room"},
            {id:"asset-actor",kind:"character",entity_id:"actor-entity",name:"Actor"},{id:"asset-other",kind:"character",entity_id:"other-entity",name:"Other"}],
        scene_registry:[{id:"room",name:"Room"},{id:"old-room",name:"Old room"}],
        character_registry:[{id:"actor-entity",name:"Actor"},{id:"other-entity",name:"Other"}],
        subject_registry:subjects,
        shots:Array.from({length:45},(_,i)=>({id:"shot-"+i,source_scene_id:"occurrence",scene_id:"old-room",timeline_id:"main",story_order:i,duration_frames:96,
            visual:"Scene",camera:{framing:"MS"},referenceAuthority:"explicit",subject_usages:[usage("environment","state_context","environment"),usage("actor",i===0?"offscreen_voice":"visible","identity")],
            keyframes:[],utterance_refs:[]})),
        segments:Array.from({length:45},(_,i)=>({id:"formal-"+i,timeline_id:"main",shot_ids:["shot-"+i],mode:"Ref2VA"})),utterances:[]};
    const draft=emptyEpisodeProduction();draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},
        source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,workflow:{},boundaries:[],
        assets:{"asset-room":{version:"v1",status:"approved",storageKey:"image:room-copy",sha256:files["image:room-copy"].sha256,nodeId:"room-node"},"asset-old-room":{version:"v1",status:"approved",storageKey:"image:old-room"},"asset-actor":{version:"v1",status:"approved",storageKey:"image:actor",nodeId:"actor-node"},"asset-other":{version:"v1",status:"approved",storageKey:"image:actor",nodeId:"other-node"}},
        shotInputs:Object.fromEntries(source.shots.map((s,i)=>[s.id,{keyframePolicy:"none",assetIds:[],sceneAssetId:i===1?"asset-old-room":i===0?"room":"asset-room"}]))} as any;
    const binding=(id:string,assetId:string,subjectId:string,pictureBindingId:string,purpose:string,storageKey:string,role:string)=>({id,assetId,subjectId,pictureBindingId,picturePurpose:[purpose],storageKey,role,usage:"reference",mediaType:"image",enabled:true,label:id,tags:[],mediaBinding:"fixed_archive"});
    const room=binding("env","asset-room","environment","room-pic","environment","image:room","scene");
    const actor=binding("actor","asset-actor","actor","portrait","identity","image:actor","character_identity");
    const wrongActor=binding("wrong","asset-other","other-actor","other-portrait","identity","image:actor","character_identity");
    const clip=(i:number)=>({id:"physical-"+i,duration:4,taskMode:"ref2va",productionClipProjection:{targetId:"formal-"+i},prompt:i===2?"<Picture 9> moves.":"<Picture 1> view.",
        referenceBindings:i===0?[room]:i===2?[room,wrongActor]:i===4?[room,actor,{...actor,id:"duplicate"}]:[room,actor],
        ...(i===0?{resultStorageKey:"video:old",status:"success",inputOutdated:true,results:[{storageKey:"video:old"}]}:{})});
    db.createCanvasProject({id:"canvas",title:"Fixture",nodes:[
        {id:"h3",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",segments:Array.from({length:45},(_,i)=>i).filter(i=>i!==3).map(clip)}},
        {id:"history",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",productionArchiveLabel:"before revision",segments:[clip(3)]}},
        {id:"foreign",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"different",segments:[clip(0)]}},
    ],connections:[]});
    db.upsertDramaEpisode({id:"ep",dramaId:"show",episodeNumber:8,title:"Episode",synopsis:"",sourceText:"Original",canvasId:"canvas",createdAt:now,updatedAt:now});
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run("ep",9,JSON.stringify(withoutDirectorProjection(draft)),0,now);
    const state=()=>({episode:db.getDramaEpisode("ep"),production:db.db.prepare("SELECT * FROM episode_productions").all(),project:db.getCanvasProject("canvas"),tasks:db.listTasks(),media:db.listMediaFiles()});
    const before=state(),service=new EpisodeProductionService(db,undefined,tmp);
    const app=express();app.use(express.json());registerDramaProductionRoutes(app,service);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/drama/episodes/ep/production/reference-audit";
    const call=async(query="")=>{const r=await fetch(url+query);return {status:r.status,data:await r.json()};};
    const started=performance.now(),response=await call();const elapsed=performance.now()-started;
    assert.equal(response.status,200,JSON.stringify(response.data));
    const audit=response.data.audit;assert.equal(audit.mediaSubmitted,false);
    assert.equal(audit.summary.formalClips,45);assert.equal(audit.summary.resolvedClips,44);assert.equal(audit.summary.historicalClips,1);
    assert.equal(audit.summary.outdatedSelectedClips,1);assert.equal(audit.summary.unverifiedSelectedClips,1);
    assert.equal(audit.details,undefined);assert.ok(audit.issues.some((i:any)=>i.clipId==="formal-1"&&i.code==="SHOT_SCENE_INPUT_MISMATCH"));
    assert.ok(!audit.issues.some((i:any)=>i.clipId==="formal-0"&&i.area==="scene"&&i.severity==="error"),JSON.stringify(audit.issues));
    assert.ok(audit.issues.some((i:any)=>i.clipId==="formal-2"&&i.code==="MISSING_BINDING"&&i.area==="character"));
    assert.ok(audit.issues.some((i:any)=>i.clipId==="formal-2"&&i.code==="prompt_reference_missing"));
    assert.ok(audit.issues.some((i:any)=>i.clipId==="formal-3"&&i.code==="CLIP_NOT_ON_CANVAS"));
    assert.ok(audit.issues.some((i:any)=>i.clipId==="formal-4"&&i.code==="DUPLICATE_ACTUAL_SLOT"));
    assert.equal(audit.summary.sceneConsistentClips,43);
    const sharedReport=audit.sharedAssetDiagnostics.find((r:any)=>r.assetId==="asset-room");
    assert.equal(sharedReport.identity.status,"resolved");assert.deepEqual(sharedReport.identity.canonical,sharedRoom);
    assert.equal(sharedReport.archive.comparison,"same_bytes");assert.equal(sharedReport.archive.canonical.sha256,files["image:room"].sha256);
    assert.equal(sharedReport.metadata.requiresReview,false);
    assert.deepEqual(sharedReport.metadata.fields,[{field:"description",disposition:"display_projection_only"}]);
    assert.ok(!audit.issues.some((i:any)=>i.code==="SHARED_METADATA_DRIFT"));
    const detail=await call("?targetIds=formal-0&detail=true");assert.equal(detail.status,200,JSON.stringify(detail.data));
    assert.equal(detail.data.audit.details.length,1);
    assert.equal(detail.data.audit.details[0].shots[0].sceneId,"old-room");assert.equal(detail.data.audit.details[0].shots[0].sceneAssetId,"room");
    assert.equal(detail.data.audit.details[0].actualReferences[0].sha256,files["image:room"].sha256);
    assert.deepEqual(state(),before);
    assert.ok((await call("?targetIds=physical-0")).status>=400);
    // The same canonical identity can retain an outdated producer's cache;
    // it is not a wrong actual reference. Real textual conflicts stay visible.
    const storedRow=String(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get("ep")!.draft_json);
    const changed=JSON.parse(storedRow);
    const changedPlan=changed.director.source.asset_plan[0];
    changedPlan.description="Independent draft description";
    changedPlan.sharedMetadataSnapshot={title:"Room",description:"Original description"};
    changed.director.sourceHash=directorHash(changed.director.source);
    changed.director.assets["asset-room"].storageKey="image:old-room";
    changed.director.assets["asset-room"].sha256=files["image:old-room"].sha256;
    const storeDraft=(value:string)=>db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(value,"ep");
    storeDraft(JSON.stringify(changed));
    const changedBefore=state(),drift=(await call("?targetIds=formal-0&detail=true")).data.audit;
    assert.equal(drift.sharedAssetDiagnostics[0].archive.comparison,"different_bytes");
    assert.deepEqual(drift.sharedAssetDiagnostics[0].metadata.fields.find((r:any)=>r.field==="description"),{
        field:"description",disposition:"both_changed",draft:"Independent draft description",shared:"Shared room description",baseline:"Original description",projected:""
    });
    assert.ok(drift.issues.some((i:any)=>i.code==="SHARED_METADATA_DRIFT"));
    assert.ok(drift.issues.some((i:any)=>i.code==="SHARED_PROJECTION_MEDIA_DRIFT"));
    assert.equal(drift.summary.sceneConsistentClips,1);assert.equal(drift.summary.archivedReferenceClips,1);
    assert.deepEqual(state(),changedBefore);
    storeDraft(storedRow);assert.deepEqual(state(),before);
    // A stored SHA claim is never accepted in place of checking changed bytes.
    fs.writeFileSync(files["image:room"].path,"tampered");
    const corrupt=await call("?targetIds=formal-0");assert.ok(corrupt.data.audit.issues.some((i:any)=>i.code==="REFERENCE_ARCHIVE_UNVERIFIED"));
    assert.equal(corrupt.data.audit.summary.archivedReferenceClips,0);
    assert.equal(corrupt.data.audit.sharedAssetDiagnostics[0].archive.comparison,"source_unverified");
    assert.deepEqual(state(),before);
    // A valid archive cannot excuse a false shared-source address.
    const record=JSON.parse(String(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get("ep")?.draft_json));
    record.director.source.asset_plan[0].sharedSource={...sharedRoom,sourceNodeId:wrongShared.sourceNodeId};
    record.director.sourceHash=directorHash(record.director.source);
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(record),"ep");
    const wrongSource=await call("?targetIds=formal-0");
    assert.equal(wrongSource.status,200,JSON.stringify(wrongSource.data));
    assert.ok(wrongSource.data.audit.issues.some((i:any)=>i.code==="SHARED_SOURCE_CONFLICT"));
    assert.equal(wrongSource.data.audit.sharedAssetDiagnostics[0].archive.comparison,"identity_unverified");
    console.log("reference audit fixture elapsed ms:",Math.round(elapsed),"summary bytes:",Buffer.byteLength(JSON.stringify(audit)));
});

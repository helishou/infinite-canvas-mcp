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

test("formal reference repair is previewed, exact, transactional, idempotent and edit-only",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"reference-audit-")),db=new BackendDatabase(path.join(tmp,"db.sqlite")),now="2026-01-01T00:00:00.000Z";
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"show",name:"Fixture",isDrama:true,createdAt:now});
    const files:Record<string,{sha256:string;path:string}>={};
    for(const [key,name,mimeType,bytes] of [
        ["image:room","room.png","image/png",Buffer.from("room-bytes")],
        ["image:old-room","old-room.png","image/png",Buffer.from("old-room-bytes")],
        ["image:actor","actor.png","image/png",Buffer.from("actor-bytes")],
        ["video:old","old.mp4","video/mp4",Buffer.from("historical-video")]
    ] as const){
        const filePath=path.join(tmp,name),sha256=createHash("sha256").update(bytes).digest("hex");fs.writeFileSync(filePath,bytes);
        db.upsertMediaFile({storageKey:key,filePath,mimeType,bytes:bytes.length,width:64,height:64,durationMs:mimeType.startsWith("video")?4000:null,createdAt:now,sha256});
        files[key]={sha256,path:filePath};
    }
    const shared=(id:string,key:string)=>sourceOf(db.upsertAsset({id,kind:"scene",title:"Room",dramaId:"show",coverUrl:"",tags:[],folderId:null,note:null,source:"studio",metadata:{},data:{name:"Room",image:{storageKey:key,url:"/media/"+key,name:"Room",mimeType:"image/png",width:64,height:64,bytes:10}},createdAt:now,updatedAt:now}))!;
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
        asset_plan:[{id:"asset-room",kind:"scene",entity_id:"room",name:"Room",sharedSource:sharedRoom},{id:"asset-old-room",kind:"scene",entity_id:"old-room",name:"Old room"},
            {id:"asset-actor",kind:"character",entity_id:"actor-entity",name:"Actor"},{id:"asset-other",kind:"character",entity_id:"other-entity",name:"Other"}],
        scene_registry:[{id:"room",name:"Room"},{id:"old-room",name:"Old room"}],
        character_registry:[{id:"actor-entity",name:"Actor"},{id:"other-entity",name:"Other"}],
        subject_registry:subjects,
        shots:Array.from({length:45},(_,i)=>({id:"shot-"+i,source_scene_id:"occurrence",scene_id:"old-room",timeline_id:"main",story_order:i,duration_frames:96,
            visual:"Scene",camera:{framing:"MS"},...(i===6||i===7?{dialogues:[{speaker:"Actor",text:"原文对白"}]}:{}),referenceAuthority:"explicit",subject_usages:[usage("environment","state_context","environment"),usage("actor",i===0?"offscreen_voice":"visible","identity")],
            keyframes:[],utterance_refs:[]})),
        segments:Array.from({length:45},(_,i)=>({id:"formal-"+i,timeline_id:"main",shot_ids:["shot-"+i],mode:"Ref2VA"})),utterances:[]};
    const draft=emptyEpisodeProduction();draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},
        source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,workflow:{},boundaries:[],
        assets:{"asset-room":{version:"v1",status:"approved",storageKey:"image:room",nodeId:"room-node"},"asset-old-room":{version:"v1",status:"approved",storageKey:"image:old-room"},"asset-actor":{version:"v1",status:"approved",storageKey:"image:actor",nodeId:"actor-node"},"asset-other":{version:"v1",status:"approved",storageKey:"image:actor",nodeId:"other-node"}},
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
    const service=new EpisodeProductionService(db,undefined,tmp);
    const app=express();app.use(express.json());registerDramaProductionRoutes(app,service);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/drama/episodes/ep/production/reference-audit";
    const {referencePromptEditPatch,compileReferenceSubmission}=await import("@basketikun/canvas-agent/reference-contract");
    const {segmentExecutionIndex}=await import("../drama/segment-execution.js");
    const find=(id:string)=>segmentExecutionIndex(db.getCanvasProject("canvas")!.nodes,{kind:"episode",id:"ep"}).byTarget.get(id)!;
    const get=(id:string)=>find(id).clip;
    const update=(id:string,patch:Record<string,unknown>)=>{const a=find(id);db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:a.nodeId,segmentId:a.segmentId,patch}],{runtimeWrite:true});};
    const original={...get("formal-5"),prompt:"The room <Picture 1>. Actor <Picture 2>. <d>Keep <Picture 1></d>",referenceBindings:[room,actor],referenceOrder:["env","actor"]};
    const removed={...original,referenceBindings:[actor],referenceOrder:["actor"]};
    const pending={...removed,...referencePromptEditPatch(db.getCanvasProject("canvas")!,original,removed)};
    update("formal-5",{prompt:pending.prompt,productionClipProjection:pending.productionClipProjection,referenceBindings:[actor,room],referenceOrder:["actor","env"],resultStorageKey:"video:old",status:"success",results:[{storageKey:"video:old"}]});
    assert.ok(compileReferenceSubmission(db.getCanvasProject("canvas")!,get("formal-5")).issues.some(i=>i.code==="prompt_reference_identity_changed"));
    // Different identity: same position and bytes do not prove the old semantic reference.
    const fullPrompt=(description:string)=>`subject_definitions:\n<Subject 1> is the scene in <Picture 1>.\n<Subject 2> is the actor in <Picture 2>.\nsummary:\n${description}\nretention_analysis:\nNatural action in <Picture 1>.\ndetailed_description:\n[Shot 1] 0-4s - ${description} <Subject 2> (S1) says: <d>[Chinese]原文对白</d>\noverall_soundscape:\nQuiet room.\nnon_diegetic_music:\nN/A`;
    const wrong={...original,prompt:fullPrompt("Old room <Picture 1> framing."),referenceBindings:[{...room,id:"old-room",subjectId:"old-env",assetId:"asset-old-room",pictureBindingId:"old-room-picture",storageKey:"image:old-room"},actor],referenceOrder:["old-room","actor"]};
    const changed={...wrong,referenceBindings:[room,actor],referenceOrder:["env","actor"]};
    const wrongPatch=referencePromptEditPatch(db.getCanvasProject("canvas")!,wrong,changed);
    for(const no of [6,7])update("formal-"+no,{prompt:changed.prompt,referenceBindings:changed.referenceBindings,referenceOrder:changed.referenceOrder,...wrongPatch,productionClipProjection:{...wrongPatch.productionClipProjection,targetId:"formal-"+no},sourceShotId:"shot-"+no,storyboardShots:[{id:"shot-"+no,duration:4}],resultStorageKey:"video:old",results:[{storageKey:"video:old"}],status:"success"});
    const post=async(action:string,body:unknown)=>{const r=await fetch(url.replace(/reference-audit$/,"reference-repair/"+action),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const snapshot=state();
    const preview=await post("preview",{targetIds:["formal-5","formal-6"]});
    assert.equal(preview.status,200,JSON.stringify(preview.data));
    assert.equal(preview.data.rows[0].status,"repairable",JSON.stringify(preview.data));
    assert.equal(preview.data.rows[1].status,"author_review",JSON.stringify(preview.data));
    assert.equal(preview.data.plan.targets.length,1);
    assert.deepEqual(state(),snapshot);
    assert.equal((await post("apply",{editOnly:true,plan:{...preview.data.plan,planId:"0".repeat(64)}})).status,400);
    assert.equal((await post("apply",{plan:preview.data.plan})).status,400);
    fs.writeFileSync(files["image:room"].path,"tampered");
    assert.notEqual((await post("apply",{editOnly:true,plan:preview.data.plan})).status,200);
    assert.deepEqual(state(),snapshot);
    fs.writeFileSync(files["image:room"].path,"room-bytes");
    const planFile=path.join(tmp,"repair.json");fs.writeFileSync(planFile,JSON.stringify(preview.data));
    const child=await import("node:child_process"),{promisify}=await import("node:util");
    const cli=async(args:string[])=>JSON.parse((await promisify(child.execFile)(process.execPath,[path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js"),...args],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url.split("/drama/")[0],INFINITE_CANVAS_BACKEND_TOKEN:"test"}})).stdout);
    const cliPreview=await cli(["refs","repair-preview","--episode","ep","--clips","formal-5,formal-6"]);
    assert.equal(cliPreview.plan.planId,preview.data.plan.planId);
    const saved=await cli(["refs","repair-apply","--plan",planFile,"--edit-only"]);
    assert.equal(saved.repaired,1);assert.equal(saved.mediaSubmitted,false);
    assert.equal(get("formal-5").prompt,"The room <Picture 2>. Actor <Picture 1>. <d>Keep <Picture 1></d>");
    assert.equal(get("formal-5").resultStorageKey,"video:old");
    assert.deepEqual(get("formal-5").results,[{storageKey:"video:old"}]);
    assert.equal(get("formal-5").inputOutdated,true);
    assert.equal(get("formal-6").prompt,changed.prompt);
    assert.deepEqual(state().production,snapshot.production);assert.deepEqual(state().tasks,snapshot.tasks);assert.deepEqual(state().media,snapshot.media);
    const replay=await cli(["refs","repair-apply","--plan",planFile,"--edit-only"]);
    assert.equal(replay.replayed,true);assert.equal(replay.canvasRevision,saved.canvasRevision);
    const after=await post("preview",{targetIds:["formal-5","formal-6"]});
    assert.equal(after.data.rows[0].status,"unchanged");assert.equal(after.data.rows[1].status,"author_review");

    // M8: one actual Backend snapshot, author-only edit scope (no background model),
    // verified current and recorded old archives, actual CLI and transactional replay.
    const reviewed=await cli(["refs","review-context","--episode","ep","--clips","formal-5,formal-6,formal-7"]);
    assert.deepEqual(reviewed.rows.map((r:any)=>r.status),["unchanged","author_review","author_review"]);
    assert.deepEqual(reviewed.rows.map((r:any)=>r.clipNumber),[6,7,8]);
    assert.ok(reviewed.rows[1].authorBasis,JSON.stringify(reviewed.rows[1]));
    assert.ok(reviewed.rows[2].authorBasis,JSON.stringify(reviewed.rows[2]));
    assert.ok(reviewed.archives.some((a:any)=>a.storageKey==="image:old-room"&&a.sha256===files["image:old-room"].sha256&&a.verified));
    assert.equal(reviewed.mediaSubmitted,false);assert.equal(reviewed.mediaAuthorized,false);
    assert.equal(reviewed.rows[1].shots[0].source_scene_id,"occurrence");
    const correction=fullPrompt("The current room <Picture 1> at eye level.").replace("<Subject 1> is the scene in <Picture 1>.","<Subject 1> is the current scene Room in <Picture 1>.");
    const edits=reviewed.rows.slice(1).map((row:any)=>({targetId:row.targetId,basis:row.authorBasis,prompt:correction,
        reviewedCitations:row.citationEvidence.citations.filter((c:any)=>c.token==="<Picture 1>"||c.token==="<Subject 1>").map((c:any)=>({token:c.token,slotId:c.current.slotId}))}));
    assert.equal(reviewed.rows[1].dialogue[0].dialogues[0].text,"原文对白");
    const frozen=state(),apply=(edits:any[])=>post("author-apply",{editOnly:true,edits});
    assert.ok(edits[0].reviewedCitations.length);
    assert.equal((await apply(edits.map(({reviewedCitations,...e}:any)=>e))).status,400);
    assert.equal((await apply([edits[0],{...edits[1],reviewedCitations:[{...edits[1].reviewedCitations[0],slotId:"wrong"}]}])).status,400);
    assert.deepEqual(state(),frozen);
    assert.equal((await apply([edits[0],edits[0]])).status,400);assert.deepEqual(state(),frozen);
    assert.equal((await post("author-apply",{edits})).status,400);
    assert.equal((await apply([edits[0],{...edits[1],basis:"0".repeat(64)}])).status,409);
    assert.deepEqual(state(),frozen);
    assert.equal((await apply([edits[0],{...edits[1],prompt:changed.prompt+" Unrelated flourish."}])).status,400);
    assert.deepEqual(state(),frozen);
    assert.equal((await apply([edits[0],{...edits[1],prompt:correction.replace("Quiet room.","<d>[Chinese]新增台词</d>")}])).status,400);
    assert.equal((await apply([edits[0],{...edits[1],prompt:correction.replace("原文对白","擅改台词")}])).status,400);
    assert.deepEqual(state(),frozen);
    fs.writeFileSync(files["image:old-room"].path,"tampered historical evidence");
    assert.equal((await apply(edits)).status,409);assert.deepEqual(state(),frozen);
    fs.writeFileSync(files["image:old-room"].path,"old-room-bytes");
    fs.writeFileSync(files["image:room"].path,"tampered current evidence");
    assert.equal((await apply(edits)).status,409);assert.deepEqual(state(),frozen);
    fs.writeFileSync(files["image:room"].path,"room-bytes");
    const authorPlan=path.join(tmp,"author-review.json");fs.writeFileSync(authorPlan,JSON.stringify({episodeId:"ep",edits}));
    const applied=await cli(["refs","review-apply","--episode","ep","--plan",authorPlan,"--edit-only"]);
    assert.equal(applied.repaired,2);assert.equal(applied.mediaSubmitted,false);assert.equal(applied.mediaAuthorized,false);
    assert.equal(applied.canvasRevision,Number(frozen.project!.revision)+1);
    for(const id of ["formal-6","formal-7"]){
        assert.equal(get(id).prompt,correction);assert.equal(get(id).resultStorageKey,"video:old");
        assert.deepEqual(get(id).results,[{storageKey:"video:old"}]);assert.equal(get(id).inputOutdated,true);
    }
    assert.deepEqual(state().episode,frozen.episode);assert.deepEqual(state().production,frozen.production);assert.deepEqual(state().tasks,frozen.tasks);assert.deepEqual(state().media,frozen.media);
    assert.equal(state().tasks.length,0);
    const untouched=(project:any)=>project.nodes.map((node:any)=>node.id!=="h3"?node:{...node,metadata:{...node.metadata,segments:node.metadata.segments.filter((clip:any)=>!["formal-6","formal-7"].includes(clip.productionClipProjection?.targetId))}});
    assert.deepEqual(untouched(state().project),untouched(frozen.project));
    assert.equal(get("formal-5").prompt,"The room <Picture 2>. Actor <Picture 1>. <d>Keep <Picture 1></d>");
    const noChanges=state(),authorReplay=await cli(["refs","review-apply","--episode","ep","--plan",authorPlan,"--edit-only"]);
    assert.equal(authorReplay.replayed,true);assert.equal(authorReplay.canvasRevision,applied.canvasRevision);assert.deepEqual(state(),noChanges);
    const audited=await cli(["refs","audit","--episode","ep","--clips","formal-6,formal-7"]);
    assert.equal(audited.summary.errorCount,0,JSON.stringify(audited));
});

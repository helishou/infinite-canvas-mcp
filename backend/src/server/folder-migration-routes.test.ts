import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash,randomBytes} from "node:crypto";
import {once} from "node:events";
import http from "node:http";
import express from "express";
import {BackendDatabase} from "../db.js";
import {FolderMigrationService,recoverMigratedEpisodeSources} from "../drama/folder-migration.js";
import {EpisodeProductionService} from "../drama/production.js";
import {directorHash,withoutDirectorProjection} from "../drama/director.js";
import {emptyEpisodeProduction,dramaProductionPlanSchema} from "@basketikun/canvas-agent/drama/production-contract";
import {readFolderProject,hashFolderFile} from "@basketikun/canvas-agent/drama/folder-project";
import {readFolderHistory,folderClipInput,folderExecutionHash} from "@basketikun/canvas-agent/drama/folder-execution";
import {resolveFolderReferences,previewFolderLook} from "@basketikun/canvas-agent/drama/folder-references";
import {applyFolderEditPlan,buildFolderEditPlan} from "@basketikun/canvas-agent/drama/folder-transactions";
import {registerFolderProjectRoutes} from "./folder-project-routes.js";

test("migration HTTP and CLI duplicate the exact SQLite draft and archived takes without writing source, reject stale/bad/occupied copies and verify rollback",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-migration-")),db=new BackendDatabase(path.join(tmp,"db.sqlite")),now="2026-01-01T00:00:00.000Z";
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"show",name:"Fixture",description:"世界观",outline:"大纲",isDrama:true,createdAt:now,productionPlan:dramaProductionPlanSchema.parse({directingRules:{pacing:"standard",dialogueDensity:"sparse"}})});
    const files:Record<string,{sha256:string;path:string}>={};
    for(const [key,filename,mimeType,bytes] of [
        ["image:hero","hero.png","image/png",Buffer.from("image-bytes")],
        ["image:hero-night","hero-night.png","image/png",Buffer.from("night-image-bytes")],
        ["image:scene","scene.png","image/png",Buffer.from("scene-bytes")],
        ["image:prop","prop.png","image/png",Buffer.from("prop-bytes")],
        ["image:visitor","visitor.png","image/png",Buffer.from("visitor-bytes")],
        ["video:current","current.mp4","video/mp4",Buffer.from("current video")],
        ["video:older","older.mp4","video/mp4",Buffer.from("older video")],
        ["video:final","final.mp4","video/mp4",Buffer.from("final video")]
    ] as const){
        const filePath=path.join(tmp,filename),sha256=createHash("sha256").update(bytes).digest("hex");fs.writeFileSync(filePath,bytes);
        db.upsertMediaFile({storageKey:key,filePath,mimeType,bytes:bytes.length,width:64,height:64,durationMs:mimeType.startsWith("video")?4000:null,createdAt:now,sha256});files[key]={sha256,path:filePath};
    }
    const subject={id:"hero",kind:"character",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"character",id:"hero"},pictureBindings:[{id:"portrait",assetId:"asset-hero",sourceNode:{projectId:"canvas",nodeId:"portrait"},selection:{mode:"node_selection"},provides:["identity"],defaultFor:["identity"],retain:[],exclude:[],applicableState:{}}]};
    const pinned={...subject.pictureBindings[0],id:"pinned",selection:{mode:"selected_result",resultId:"portrait:character-image:image:hero-night"},defaultFor:[]};
    subject.pictureBindings.push(pinned as any);
    const room={id:"room-sub",kind:"scene",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"scene",id:"room"},pictureBindings:[{id:"room-pic",assetId:"asset-room",sourceNode:{projectId:"canvas",nodeId:"room"},selection:{mode:"node_selection"},provides:["environment"],defaultFor:["environment"],retain:[],exclude:[],applicableState:{}}]};
    const visitor={...subject,id:"visitor",entityRef:{...subject.entityRef,id:"visitor"},pictureBindings:[{...subject.pictureBindings[0],id:"visitor-pic",assetId:"asset-visitor"}]};
    const prop={id:"prop-sub",kind:"prop",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"prop",id:"prop"},pictureBindings:[{...room.pictureBindings[0],id:"prop-pic",assetId:"asset-prop",provides:["prop"],defaultFor:["prop"]}]};
    const source={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,background_music_enabled:false,ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
        script_scenes:[{id:"scene",scene_id:"room",scene_name:"Room",text:"Original"}],asset_plan:[{id:"asset-hero",kind:"character"}],character_registry:[{id:"hero",name:"Hero"}],scene_registry:[{id:"room",name:"Room"}],subject_registry:[subject,room,visitor,prop],
        shots:[{id:"shot",source_scene_id:"scene",scene_id:"room",timeline_id:"main",story_order:0,duration_frames:96,visual:"Actor enters.",camera:{framing:"MS"},subject_usages:[{subjectId:"hero",presentation:"visible",pictureBindingIds:["portrait"],referencePurpose:["identity"],continuityFactIds:[],stateRequirements:[]}],keyframes:[],utterance_refs:[]}],
        segments:[{id:"target",timeline_id:"main",shot_ids:["shot"],mode:"Ref2VA"}],utterances:[]};
    const first=source.shots[0],roomUsage={subjectId:"room-sub",presentation:"state_context",pictureBindingIds:[],referencePurpose:["environment"],continuityFactIds:[],stateRequirements:[]};
    source.shots=Array.from({length:26},(_,i)=>({...structuredClone(first),id:i===0?"shot":"shot-"+(i+1),story_order:i,subject_usages:[
        roomUsage,...(i===25?[]:[{...first.subject_usages[0],presentation:i===24?"offscreen_voice":"visible",pictureBindingIds:i===23?["pinned"]:i===24?[]:["portrait"]}])
    ]}));
    // Exact observed production shape: scene, hero, prop, visitor (not category grouped).
    source.shots[0].subject_usages.push({...first.subject_usages[0],subjectId:"prop-sub",pictureBindingIds:["prop-pic"],referencePurpose:["prop"]},{...first.subject_usages[0],subjectId:"visitor",pictureBindingIds:["visitor-pic"]});
    Object.assign(source.shots[0],{dialogues:[{speaker:"Hero",text:"你好"}],utterance_refs:[{utteranceId:"hello",role:"speaker",textStart:0,textEnd:2,localStartFrame:0,localEndFrame:24}]});
    (source.utterances as any[]).push({id:"hello",speakerSubjectId:"hero",text:"你好",start:{shotId:"shot",localFrame:0},end:{shotId:"shot",localFrame:24}});
    source.segments=source.shots.map((shot,i)=>({id:i===0?"target":"target-"+(i+1),timeline_id:"main",shot_ids:[shot.id],mode:"Ref2VA"}));
    const draft=emptyEpisodeProduction();draft.settings.directingRules={cameraDynamics:8};draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,workflow:{finalResource:{storageKey:"video:final",at:now,stale:false}},boundaries:[{from:"target",to:"target-2",tailFrame:true,motionContext:false,reason:"Original action edge"}],assets:{},shotInputs:{}} as any;
    const segments=source.segments.map((segment,i)=>{
        const refs=[{id:"scene-"+i,assetId:"asset-room",subjectId:"room-sub",pictureBindingId:"room-pic",picturePurpose:["environment"],storageKey:"image:scene",role:"scene"}];
        if(i<24)refs.push({id:"reference-"+i,assetId:"asset-hero",subjectId:"hero",pictureBindingId:i===23?"pinned":"portrait",picturePurpose:["identity"],storageKey:i===23?"image:hero-night":"image:hero",role:"character_identity"});
        if(i===0)refs.push({id:"prop-0",assetId:"asset-prop",subjectId:"prop-sub",pictureBindingId:"prop-pic",picturePurpose:["prop"],storageKey:"image:prop",role:"prop"},{id:"visitor-0",assetId:"asset-visitor",subjectId:"visitor",pictureBindingId:"visitor-pic",picturePurpose:["identity"],storageKey:"image:visitor",role:"character_identity"});
        return {id:i===0?"physical":"physical-"+(i+1),duration:4,taskMode:"ref2va",productionClipProjection:{targetId:segment.id},
            prompt:i<24?"The actor <Picture 2> enters.":"Room <Picture 1>.",...(i===0?{resultStorageKey:"video:current",status:"success",inputOutdated:true,archived:true,archivedAt:now,results:[{storageKey:"video:current"}]}:i===25?{inputLocked:true,inputLockedAt:now}:{}),
            referenceBindings:refs.map(r=>({...r,usage:"reference",mediaType:"image",enabled:true,label:r.subjectId,tags:[],mediaBinding:"fixed_archive"}))};
    });
    db.createCanvasProject({id:"canvas",title:"Fixture",nodes:[{id:"h3",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",productionSceneId:"scene",segments}}],connections:[]});
    db.upsertDramaEpisode({id:"ep",dramaId:"show",episodeNumber:6,title:"Episode",synopsis:" synopsis ",sourceText:"原文全文",canvasId:"canvas",createdAt:now,updatedAt:now});
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run("ep",9,JSON.stringify(withoutDirectorProjection(draft)),0,now);
    db.db.prepare("INSERT INTO clip_video_versions(episode_id,version,clip_id,segment_id,title,storage_key,source,kind,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("ep",2,"target","physical","Old","video:older","take","video",files["video:older"].sha256,now,now);
    db.db.prepare("INSERT INTO clip_video_versions(episode_id,version,clip_id,segment_id,title,storage_key,source,kind,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("ep",1,"removed-target","removed-physical","Removed clip","video:older","take","video",files["video:older"].sha256,now,now);
    const snapshot=()=>({ep:db.getDramaEpisode("ep"),canvas:db.getCanvasProject("canvas"),prod:db.db.prepare("SELECT * FROM episode_productions WHERE episode_id='ep'").get(),takes:db.db.prepare("SELECT * FROM clip_video_versions").all(),tasks:db.listTasks(),media:db.listMediaFiles()});
    const before=snapshot(),migration=new FolderMigrationService(db,new EpisodeProductionService(db,undefined,tmp));
    const proxyProof=randomBytes(32).toString("hex");
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"},undefined,migration,proxyProof);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    // Exercise the real stable public proxy used by both dev and start:backend.
    // A dynamically loaded JS entry is not part of the Backend TS build.
    const {createStableBackendProxy}=await import(new URL("../../../scripts/dev-backend-proxy.mjs",import.meta.url).href);
    const proxy=createStableBackendProxy({port:0,targetPort:(server.address() as any).port,listenHost:"0.0.0.0",folderLocalProof:proxyProof});
    await once(proxy.server,"listening");proxy.setBackendReady(true);t.after(()=>proxy.close());
    const url="http://127.0.0.1:"+proxy.server.address().port;
    // Never destroy a live or pooled upstream socket after reading a response:
    // the proxy may reuse it before Windows has delivered the FIN/RST.
    // The ordinary HTTP connection lifetime is part of this integration test.
    const call=async(action:string,body:unknown,token="test")=>{
        try{
            const r=await fetch(url+"/folder-projects/migration/"+action,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json",connection:"close"},body:JSON.stringify(body)});
            return {status:r.status,data:await r.json()};
        }catch(error){throw new Error("Migration HTTP "+action+" failed",{cause:error});}
    };
    const sourceRequest={dramaId:"show",episodeIds:["ep"]};
    // A valid credential alone never turns a remote or forwarded request into local.
    const rejected=async(headers:Record<string,string>,base=url)=>{
        const result=await new Promise<{status:number;data:any}>((resolve,reject)=>{
            const req=http.request(base+"/folder-projects/migration/preview",{method:"POST",headers:{authorization:"Bearer test","content-type":"application/json",...headers}},res=>{
                let body="";res.setEncoding("utf8");res.on("data",chunk=>body+=chunk);
                res.on("end",()=>resolve({status:res.statusCode!,data:JSON.parse(body)}));
            });req.on("error",reject);req.end(JSON.stringify(sourceRequest));
        });
        assert.equal(result.status,403,JSON.stringify(headers));assert.equal(result.data.code,"FOLDER_LOCAL_ONLY");
    };
    await rejected({host:"192.168.1.20:17370"});
    await rejected({origin:"http://192.168.1.20:3001"});
    await rejected({"x-forwarded-for":"127.0.0.1"});
    await rejected({forwarded:"for=127.0.0.1"});
    await rejected({"x-forwarded-host":"localhost"});
    await rejected({via:"1.1 unrelated-proxy"});
    await rejected({"x-ic-folder-local-proof":"forged"});
    await rejected({"x-ic-folder-local-proof":"forged","x-forwarded-for":"127.0.0.1"},"http://127.0.0.1:"+(server.address() as any).port);
    await rejected({authorization:"Bearer wrong"});
    await rejected({authorization:""});
    assert.deepEqual(snapshot(),before);
    const preview=await call("preview",sourceRequest);assert.equal(preview.status,200,JSON.stringify(preview.data));assert.deepEqual(preview.data.blocking,[]);
    assert.deepEqual(snapshot(),before);assert.equal((await call("preview",sourceRequest,"bad")).status,403);
    const destination=path.join(tmp,"万妖 工程 [迁移]"),request={...sourceRequest,expectedHash:preview.data.planHash,directory:destination};
    assert.equal((await call("copy",{...request,expectedHash:"0".repeat(64)})).status,400);assert.equal(fs.existsSync(destination),false);
    const flushBefore=fs.fsyncSync.bind(fs),openBefore=fs.openSync.bind(fs);let copiedFd:number|undefined;
    const opened=t.mock.method(fs,"openSync",((file:any,flags:any,mode?:number)=>{
        const fd=openBefore(file,flags,mode);
        if(typeof file==="string"&&file.includes(".canvas-migration-")&&file.endsWith(".mp4")&&flags==="r+")copiedFd=fd;
        return fd;
    }) as typeof fs.openSync);
    const failedFlush=t.mock.method(fs,"fsyncSync",(fd:number)=>{
        if(fd===copiedFd)throw Object.assign(new Error("Simulated copied-media fsync failure"),{code:"EPERM"});
        flushBefore(fd);
    });
    const failed=await call("copy",request);
    assert.equal(failed.status,400,JSON.stringify(failed.data));assert.match(failed.data.error,/Simulated copied-media fsync failure/);
    assert.equal(fs.existsSync(destination),false);assert.deepEqual(snapshot(),before);
    assert.ok(fs.readdirSync(tmp).some(name=>name.startsWith(".canvas-migration-")));
    opened.mock.restore();failedFlush.mock.restore();
    const copied=await call("copy",request);assert.equal(copied.status,200,JSON.stringify(copied.data));assert.deepEqual(snapshot(),before);
    const folder=readFolderProject(destination),epId="06-Episode",ep=folder.episodes[epId],sceneId="01-Room";
    assert.ok(ep,"episode 06-Episode exists");
    assert.deepEqual(folder.project.directingRules,{pacing:"standard",dialogueDensity:"sparse"});
    assert.deepEqual(ep.directingRules,{cameraDynamics:8});
    assert.equal(ep.sourceText,"原文全文");assert.equal(ep.sourceFormat,"novel");assert.equal(ep.script,"原文全文");assert.equal(ep.legacyEpisodeNumber,6);assert.equal(ep.prompts["clip-01"],"The actor <Picture 2> enters.");assert.equal(ep.sceneRecords[sceneId].shots[0].legacyShotId,"shot");
    assert.deepEqual(ep.boundaries,[{from:"clip-01",to:"clip-02",tailFrame:true,motionContext:false,reason:"Original action edge"}]);
    assert.equal(ep.fps_num,24);assert.equal(ep.fps_den,1);
    assert.deepEqual(ep.sceneRecords[sceneId].shots[0].subtitleUtterances,[{...source.utterances[0] as object,speakerName:"Hero"}]);
    assert.deepEqual(ep.sceneRecords[sceneId].shots[0].utterance_refs,source.shots[0].utterance_refs);
    const originalRefs=resolveFolderReferences(folder);
    assert.equal(originalRefs.length,26);assert.equal(originalRefs[0].references[0].sha256,files["image:scene"].sha256);
    assert.equal(originalRefs[0].references[1].sha256,files["image:hero"].sha256);
    assert.equal(folder.project.formatVersion,2);
    assert.deepEqual(originalRefs[0].references.map(r=>[r.picture,r.kind,r.sha256]),[[1,"scene",files["image:scene"].sha256],[2,"character",files["image:hero"].sha256],[3,"prop",files["image:prop"].sha256],[4,"character",files["image:visitor"].sha256]]);
    assert.equal(ep.sceneRecords[sceneId].clips[0].pictureOrder?.length,4);
    assert.equal(ep.sceneRecords[sceneId].clips[0].archived,true);assert.equal(ep.sceneRecords[sceneId].clips[0].archivedAt,now);
    assert.ok(!ep.sceneRecords[sceneId].clips[1].pictureOrder);
    const lastClip=Object.values(ep.sceneRecords).flatMap(s=>s.clips).find(c=>c.id==="clip-26")!;assert.equal(lastClip.inputLocked,true);assert.equal(lastClip.inputLockedAt,now);
    const hero=Object.values(folder.assets).find(a=>a.legacySubjectId==="hero")!;const nextLook=originalRefs[23].references[1].lookId;
    assert.equal(originalRefs[24].references.length,1);assert.equal(originalRefs[25].references.length,1);
    const look=previewFolderLook(folder,{assetId:hero.id,lookId:nextLook,episodeId:epId});
    assert.equal(look.affected.length,23);assert.deepEqual(look.unchanged.map(c=>c.reason),["overridden","offscreen","unrelated"]);
    assert.equal(look.plan?.changes.length,1);
    assert.throws(()=>applyFolderEditPlan(destination,look.plan!),/段已归档/);
    const scenePath="episodes/"+epId+"/scenes/"+sceneId+".json",originalSceneBytes=fs.readFileSync(path.join(destination,scenePath));
    const changeArchive=(archived:boolean)=>{
        const live=readFolderProject(destination),scene=live.episodes[epId].sceneRecords[sceneId];
        const clips=scene.clips.map(c=>{if(c.id!=="clip-01")return c;const next={...c,archived};if(archived)next.archivedAt=now;else delete next.archivedAt;return next;});
        return applyFolderEditPlan(destination,buildFolderEditPlan(live.inputHashes,[{path:scenePath,after:JSON.stringify({...scene,clips},null,2)+"\n"}]));
    };
    assert.equal(changeArchive(false).writes,1);
    const editableLook=previewFolderLook(readFolderProject(destination),{assetId:hero.id,lookId:nextLook,episodeId:epId});
    assert.equal(applyFolderEditPlan(destination,editableLook.plan!).writes,1);
    const afterLook=readFolderProject(destination),rebound=resolveFolderReferences(afterLook);
    assert.equal(rebound.filter((r,i)=>i<23&&r.references[1].sha256===files["image:hero-night"].sha256).length,23);
    assert.equal(rebound[23].references[1].sha256,originalRefs[23].references[1].sha256);
    assert.deepEqual(rebound[0].references.map(r=>[r.picture,r.sha256]),[[1,files["image:scene"].sha256],[2,files["image:hero-night"].sha256],[3,files["image:prop"].sha256],[4,files["image:visitor"].sha256]]);
    assert.deepEqual(rebound.slice(24),originalRefs.slice(24));
    assert.equal(afterLook.episodes[epId].prompts["clip-01"],ep.prompts["clip-01"]);
    assert.deepEqual(afterLook.episodes[epId].selections,ep.selections);
    assert.deepEqual(snapshot(),before);
    assert.equal(applyFolderEditPlan(destination,editableLook.plan!).writes,0);
    // Return only this independent test copy to its original source basis for the existing verify tests.
    const reverse=previewFolderLook(afterLook,{assetId:hero.id,lookId:originalRefs[0].references[1].lookId,episodeId:epId});
    assert.equal(applyFolderEditPlan(destination,reverse.plan!).writes,1);
    assert.equal(changeArchive(true).writes,1);
    // Restore exact migrated source bytes after testing formal archive transitions.
    fs.writeFileSync(path.join(destination,scenePath),originalSceneBytes);
    assert.equal(hashFolderFile(destination,ep.selections["clip-01"].file),files["video:current"].sha256);
    const historyBackup=JSON.parse(fs.readFileSync(path.join(destination,".canvas/migration/06-Episode/all-video-versions.json"),"utf8"));
    assert.ok(historyBackup.some((v:any)=>v.clip_id==="removed-target"&&v.sha256===files["video:older"].sha256));
    const historical=readFolderHistory(folder,epId,"clip-01");assert.equal(historical.takes.length,2);assert.ok(historical.takes.every(t=>t.source==="local"&&t.legacy));assert.equal(historical.takes.find(t=>t.legacy?.type==="take")?.sha256,files["video:older"].sha256);
    assert.equal((await call("copy",request)).status,400);assert.deepEqual(snapshot(),before);
    const verified=await call("verify",{directory:destination});assert.equal(verified.data.originalMatches,true);assert.equal(verified.data.folderMatches,true);
    fs.writeFileSync(path.join(destination,"episodes/06-Episode/prompts/clip-01.md"),"Changed in folder");
    const changed=await call("verify",{directory:destination});assert.equal(changed.data.originalMatches,true);assert.equal(changed.data.folderMatches,false);assert.deepEqual(changed.data.changedFiles,["episodes/06-Episode/prompts/clip-01.md"]);
    const child=await import("node:child_process"),util=await import("node:util");const cli=await util.promisify(child.execFile)(process.execPath,[path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js"),"folder","migrate-verify",destination],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url,INFINITE_CANVAS_BACKEND_TOKEN:"test"}});
    assert.equal(JSON.parse(cli.stdout).originalStillAvailable,true);assert.deepEqual(snapshot(),before);
    fs.writeFileSync(path.join(destination,"episodes/06-Episode/episode.json"),"invalid JSON");
    const invalid=await call("verify",{directory:destination});assert.equal(invalid.status,200);assert.equal(invalid.data.folderValid,false);assert.ok(invalid.data.changedFiles.includes("episodes/06-Episode/episode.json"));
    const receiptPath=path.join(destination,"migration.json"),receipt=JSON.parse(fs.readFileSync(receiptPath,"utf8"));
    fs.writeFileSync(receiptPath,JSON.stringify({...receipt,files:{}}));
    assert.equal((await call("verify",{directory:destination})).status,400);
    fs.writeFileSync(files["image:hero"].path,"tampered img");
    const blocked=await call("preview",sourceRequest);assert.equal(blocked.status,200);assert.ok(blocked.data.blocking.length>0);
});

test("migration models legacy reference shapes from the compiled Pictures: unmapped binding ids, clothing, duplicate identities, animal Subjects, Subject-less Pictures, recurring scenes and live continuation become exact folder Pictures with warnings, while stale historical receipts never block and a changed current Picture still does",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-migration-legacy-")),db=new BackendDatabase(path.join(tmp,"db.sqlite")),now="2026-01-01T00:00:00.000Z";
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"legacy",name:"Legacy",isDrama:true,createdAt:now});
    const files:Record<string,string>={};
    for(const [key,name] of [["image:room","room"],["image:hero-turn","hero-turn"],["image:hero-outfit","hero-outfit"],["image:maid-a","maid-a"],["image:maid-b","maid-b"],["image:pig","pig"],["image:blocking","blocking"],["image:story","story"],["image:keyframe","keyframe"]] as const){
        const filePath=path.join(tmp,name+".png");fs.writeFileSync(filePath,Buffer.from("bytes of "+name));
        const sha256=createHash("sha256").update("bytes of "+name).digest("hex");
        db.upsertMediaFile({storageKey:key,filePath,mimeType:"image/png",bytes:Buffer.byteLength("bytes of "+name),width:64,height:64,durationMs:null,createdAt:now,sha256});files[key]=sha256;
    }
    const binding=(id:string,provides:string[])=>({id,assetId:"asset-"+id,sourceNode:{projectId:"canvas",nodeId:id},selection:{mode:"node_selection"},provides,defaultFor:provides,applicableState:{}});
    const hero={id:"hero",kind:"character",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"character",id:"hero"},pictureBindings:[binding("pb-hero-id",["identity"]),binding("pb-hero-outfit",["clothing"])]};
    const room={id:"room",kind:"scene",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"scene",id:"room"},pictureBindings:[binding("pb-room",["environment"])]};
    const maid={id:"maid",kind:"character",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"character",id:"maid"},pictureBindings:[binding("pb-maid-a",["identity"]),binding("pb-maid-b",["identity"])]};
    const pig={id:"pig",kind:"animal",entityRef:{ownerKind:"canvas",ownerId:"shared",kind:"asset",id:"pig"},pictureBindings:[binding("pb-pig",["identity","prop"])]};
    const usage=(subjectId:string,presentation:string,pictureBindingIds:string[],referencePurpose:string[])=>({subjectId,presentation,pictureBindingIds,referencePurpose,continuityFactIds:[],stateRequirements:[]});
    const shot=(id:string,scene:string,subject_usages:unknown[])=>({id,source_scene_id:scene,scene_id:scene,timeline_id:"main",story_order:0,duration_frames:48,visual:"Legacy.",camera:{framing:"MS"},subject_usages,keyframes:[],utterance_refs:[]});
    const source:any={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,background_music_enabled:false,ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
        script_scenes:[{id:"S1",scene_id:"S1",scene_name:"Yard",text:"Yard"},{id:"S2",scene_id:"S2",scene_name:"Hall",text:"Hall"}],asset_plan:[],character_registry:[{id:"hero",name:"Hero"},{id:"maid",name:"Maid"}],scene_registry:[{id:"room",name:"Room"}],subject_registry:[hero,room,maid,pig],
        shots:[shot("a","S1",[usage("hero","visible",["pb-hero-id","pb-hero-outfit"],["identity","clothing"])]),shot("b","S1",[usage("maid","visible",["pb-maid-a","pb-maid-b"],["identity"])]),shot("c","S2",[usage("room","state_context",[],["environment"])]),shot("d","S1",[usage("pig","visible",["pb-pig"],["prop"])]),shot("e","S1",[usage("hero","visible",["pb-hero-id"],["identity"])])],
        segments:[{id:"c1",timeline_id:"main",shot_ids:["a"],mode:"Ref2VA"},{id:"c2",timeline_id:"main",shot_ids:["c"],mode:"Ref2VA"},{id:"c3",timeline_id:"main",shot_ids:["b"],mode:"Ref2VA"},{id:"c4",timeline_id:"main",shot_ids:["d","e"],mode:"Ref2VA"}],utterances:[]};
    const draft=emptyEpisodeProduction();draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,boundaries:[],assets:{},shotInputs:{}} as any;
    const pic=(r:Record<string,unknown>)=>({assetId:"asset-"+String(r.id),usage:"reference",mediaType:"image",enabled:true,label:String(r.label??""),tags:[],mediaBinding:"fixed_archive",...r});
    // Exact legacy shapes observed in production: a turnaround without binding id or
    // purpose, a clothing picture, two identities for one Subject, an animal typed
    // as prop, Subject-less blocking/storyboard/keyframe Pictures, and a visible
    // Subject whose shared picture is gone (no reference at all).
    const segments=[
        {id:"p1",duration:2,prompt:"<Picture 1> <Picture 2> <Picture 3>",referenceBindings:[pic({id:"t",subjectId:"hero",role:"character_turnaround",storageKey:"image:hero-turn",label:"hero · hero"}),pic({id:"o",subjectId:"hero",role:"character_identity",pictureBindingId:"pb-hero-outfit",picturePurpose:["clothing"],storageKey:"image:hero-outfit"}),pic({id:"k",role:"blocking",storageKey:"image:blocking",label:"站位参考（按用户确认图）"})]},
        {id:"p2",duration:2,tailFrameContinuation:true,prompt:"<Picture 1>",referenceBindings:[pic({id:"r",subjectId:"room",role:"scene",picturePurpose:["environment"],storageKey:"image:room"})]},
        {id:"p3",duration:2,prompt:"<Picture 1> <Picture 2>",referenceBindings:[pic({id:"ma",subjectId:"maid",role:"character_identity",pictureBindingId:"pb-maid-a",picturePurpose:["identity"],storageKey:"image:maid-a"}),pic({id:"mb",subjectId:"maid",role:"character_identity",pictureBindingId:"pb-maid-b",picturePurpose:["identity"],storageKey:"image:maid-b"})]},
        {id:"p4",duration:4,prompt:"<Picture 1> <Picture 2> <Picture 3> <Picture 4>",referenceBindings:[pic({id:"pg",subjectId:"pig",role:"prop",pictureBindingId:"pb-pig",picturePurpose:["prop"],storageKey:"image:pig"}),pic({id:"s",role:"storyboard",storageKey:"image:story"}),pic({id:"f",role:"keyframe",usage:"first_frame",storageKey:"image:keyframe",label:"KB10 定稿起幅关键帧"})]}
    ].map((segment,i)=>({...segment,taskMode:"ref2va",productionClipProjection:{targetId:"c"+(i+1)}}));
    db.createCanvasProject({id:"canvas",title:"Legacy",nodes:[{id:"h3",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"ep",segments}}],connections:[]});
    db.db.prepare("INSERT INTO source_chapters(id,drama_id,chapter_index,title,source_format,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("chapter-eight","legacy",8,"第 8 章","script","本集原文",now,now);
    db.upsertDramaEpisode({id:"ep",dramaId:"legacy",episodeNumber:3,title:"Episode",synopsis:"",sourceText:"",chapterIds:["chapter-eight"],canvasId:"canvas",createdAt:now,updatedAt:now});
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run("ep",4,JSON.stringify(withoutDirectorProjection(draft)),0,now);
    // Historical receipts: one stale digest for a Picture that still exists, one archive that is gone.
    const log=(id:string,references:unknown[])=>db.db.prepare("INSERT INTO generation_logs(id,project_id,node_id,segment_id,status,platform,references_json,outputs_json,started_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(id,"canvas","h3","p1","failed","test",JSON.stringify(references),"[]",now,now,now);
    log("log-stale",[{storageKey:"image:hero-turn",sha256:"0".repeat(64),mediaType:"image"}]);log("log-gone",[{storageKey:"image:gone",sha256:"1".repeat(64),mediaType:"image"}]);
    const migration=new FolderMigrationService(db,new EpisodeProductionService(db,undefined,tmp));
    const preview=migration.preview("legacy",["ep"]),messages=preview.warnings.map(w=>w.message).join("\n");
    assert.deepEqual(preview.blocking,[],JSON.stringify(preview.warnings));
    assert.match(messages,/character_turnaround→character_identity/);
    assert.match(messages,/Picture 3 without a Subject is represented as a folder prop asset: 站位参考（按用户确认图）/);
    assert.match(messages,/Picture 1 without a Subject is represented as a folder prop asset: asset-s/);
    assert.match(messages,/usage first_frame is represented as an ordinary reference picture/);
    assert.match(messages,/Visible Subject hero has no reference picture in the original; no folder entry was created/);
    assert.match(messages,/copied as separate scene run 01-Yard-r2/);
    assert.match(messages,/promoted onto the adjacent edge: tailFrame/);
    // The authored Prompt names a Picture the original could not compile either (shot e has no hero picture).
    assert.match(messages,/Authored prompt refers to absent Picture\(s\) 4: the original compiles the same Picture set/);
    assert.match(messages,/Historical archive log-stale: digest differs from the current archived bytes/);
    assert.match(messages,/Historical archive log-gone: missing, unsupported or changed archived media/);
    assert.ok(!messages.includes("State-context Subject room"),"a scene environment keeps its original meaning");
    const destination=path.join(tmp,"legacy-copy");
    const copied=migration.copy("legacy",["ep"],preview.planHash,destination);
    assert.equal(copied.sourceUnchanged,true);
    const folder=readFolderProject(destination),epId="03-Episode",ep=folder.episodes[epId],resolved=resolveFolderReferences(folder);
    assert.equal(ep.sourceChapterFiles?.length,1);
    const migratedChapterFile=ep.sourceChapterFiles![0].file;
    assert.match(migratedChapterFile,/^story\/chapters\/000008-.+\.md$/);
    assert.deepEqual(ep.sourceChapterFiles,[{file:migratedChapterFile,no:8,title:"第 8 章",sourceFormat:"script"}]);
    assert.equal(ep.sourceText,undefined);
    assert.equal(fs.readFileSync(path.join(destination,migratedChapterFile),"utf8"),"本集原文");
    assert.deepEqual(ep.scenes,["01-Yard","02-Hall","01-Yard-r2"]);
    assert.ok(ep.sceneRecords["01-Yard-r2"].legacySceneId==="S1"&&ep.sceneRecords["01-Yard"].legacySceneId==="S1");
    assert.deepEqual(ep.boundaries,[{from:"clip-02",to:"clip-03",tailFrame:true,motionContext:false,videoContinuation:false,reason:"Live physical Clip continuation flag migrated onto the formal adjacent edge"}]);
    // The exact compiled Picture bytes in the exact compiled order, per Clip (the
    // original compiler submits storyboard Pictures first, so c4 is story, pig, keyframe).
    const order=Object.fromEntries(resolved.map(r=>[r.clipId,r.references.map(p=>p.sha256)]));
    assert.deepEqual(order,{"clip-01":[files["image:hero-turn"],files["image:hero-outfit"],files["image:blocking"]],"clip-02":[files["image:room"]],"clip-03":[files["image:maid-a"],files["image:maid-b"]],"clip-04":[files["image:story"],files["image:pig"],files["image:keyframe"]]});
    assert.ok(resolved.every(r=>!r.issues.length),JSON.stringify(resolved.flatMap(r=>r.issues)));
    assert.deepEqual(resolved.find(r=>r.clipId==="clip-04")!.references.map(p=>p.shotIds),[["d"],["d"],["d"]]);
    assert.deepEqual(resolved.find(r=>r.clipId==="clip-03")!.references.map(p=>[p.kind,p.purpose,p.role]),[["character","identity","character_identity"],["character","identity","character_identity"]]);
    const c1Refs=resolved.find(r=>r.clipId==="clip-01")!.references;
    assert.deepEqual(c1Refs.map(p=>p.kind),["character","character","prop"]);
    assert.notEqual(c1Refs[0].lookId,c1Refs[1].lookId);
    assert.deepEqual(c1Refs.map(p=>[p.purpose,p.role]),[["identity","character_identity"],["identity","character_identity"],["prop","prop"]]);
    const maidAsset=Object.values(folder.assets).find(a=>a.legacySubjectId==="maid")!,pigAsset=Object.values(folder.assets).find(a=>a.legacySubjectId==="pig")!;
    assert.equal(maidAsset.kind,"character");assert.equal(Object.keys(maidAsset.looks).length,2);assert.equal(pigAsset.kind,"prop");
    assert.equal(Object.values(folder.assets).filter(a=>a.legacySubjectId==="picture:"+files["image:blocking"]).length,1);
    // Every resolved Picture byte is an exact copy of the archived media.
    for(const r of resolved)for(const p of r.references)assert.equal(hashFolderFile(destination,p.file),p.sha256);
    assert.equal(migration.verify(destination).folderMatches,true);
    // The folder opens and compiles with the normal resolver; only the Clip whose
    // Prompt already named an absent Picture in the original is flagged by the folder too.
    for(const clip of resolved)if(clip.clipId!=="clip-04")folderClipInput(folder,epId,clip.clipId);
    assert.throws(()=>folderClipInput(folder,epId,"clip-04"),/absent Picture 4/);
    // Independent problem classes in different places — a running pipeline (drama), a
    // changed current Picture (c1) and a changed selected take (c3) — are all reported
    // by one preview, each with its own context and a stable class; the historical
    // warnings above never block, and the Clips they belong to are still validated.
    fs.writeFileSync(path.join(tmp,"hero-turn.png"),"tampered");
    const takePath=path.join(tmp,"take.mp4");fs.writeFileSync(takePath,"take bytes");
    db.upsertMediaFile({storageKey:"video:take",filePath:takePath,mimeType:"video/mp4",bytes:10,width:64,height:64,durationMs:2000,createdAt:now,sha256:createHash("sha256").update("take bytes").digest("hex")});
    db.db.prepare("INSERT INTO clip_video_versions(episode_id,version,clip_id,segment_id,title,storage_key,source,kind,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("ep",1,"c3","p3","Take","video:take","take","video",createHash("sha256").update("take bytes").digest("hex"),now,now);
    fs.writeFileSync(takePath,"tampered take");
    db.db.prepare("INSERT INTO drama_pipelines(drama_id,status,review_mode,media_mode,pause_reason,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("legacy","running","auto","auto",null,0,now,now);
    const blocked=migration.preview("legacy",["ep"]);
    // The same changed take is reported by the episode-wide version scan and by its Clip.
    assert.deepEqual(blocked.blockingSummary,{PIPELINE_RUNNING:1,REFERENCE_PICTURE_UNAVAILABLE:1,MEDIA_MISSING_OR_CHANGED:2},JSON.stringify(blocked.blocking));
    assert.ok(blocked.blocking.every(i=>i.code&&i.code!=="OTHER"),JSON.stringify(blocked.blocking));
    assert.equal(blocked.blocking.find(i=>i.code==="REFERENCE_PICTURE_UNAVAILABLE")?.clipId,"clip-01");
    assert.deepEqual(blocked.blocking.filter(i=>i.code==="MEDIA_MISSING_OR_CHANGED").map(i=>[i.clipId??null,i.message]),[[null,"Archived version c3/1: missing, unsupported or changed archived media"],["clip-03","Historical video: missing, unsupported or changed archived media"]]);
    assert.ok(blocked.blocking.every(i=>!/Historical archive|Historical reference|Historical output/.test(i.message)),JSON.stringify(blocked.blocking));
    // Earlier blockers do not skip the final validation of the other Clips: c4's absent
    // Picture is only found there, so it still appears while c1, c3 and the drama are blocked.
    assert.ok(blocked.warnings.some(w=>w.clipId==="clip-04"&&/Authored prompt refers to absent Picture\(s\) 4/.test(w.message)),JSON.stringify(blocked.warnings.filter(w=>w.clipId==="clip-04")));
    assert.throws(()=>migration.copy("legacy",["ep"],blocked.planHash,path.join(tmp,"blocked-copy")),/Migration blocked: PIPELINE_RUNNING: /);
    assert.equal(fs.existsSync(path.join(tmp,"blocked-copy")),false);
});


test("migration merges same-name Chinese subjects across episodes into one asset with multiple looks and readable ids",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-migration-cn-")),db=new BackendDatabase(path.join(tmp,"db.sqlite")),now="2026-01-01T00:00:00.000Z";
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:"drama-cn",name:"万妖姬录传",isDrama:true,createdAt:now});
    const media:Record<string,string>={};
    for(const [key,name,bytes] of [["image:luchen-a","a.png","a"],["image:luchen-b","b.png","b"],["image:scene","s.png","s"],["video:v1","v1.mp4","v1"]] as const){
        const filePath=path.join(tmp,name);fs.writeFileSync(filePath,Buffer.from(bytes));
        const sha256=createHash("sha256").update(Buffer.from(bytes)).digest("hex");
        db.upsertMediaFile({storageKey:key,filePath,mimeType:name.endsWith(".mp4")?"video/mp4":"image/png",bytes:Buffer.byteLength(bytes),width:1,height:1,durationMs:name.endsWith(".mp4")?1000:null,createdAt:now,sha256});media[key]=sha256;
    }
    const makeEpisode=(id:string,num:number,title:string,subjectId:string,label:string,storageKey:string,targetId:string)=>{
        const subject={id:subjectId,kind:"character",entityRef:{ownerKind:"episode",ownerId:id,kind:"character",id:"CHAR-"+subjectId},pictureBindings:[{id:"pb",assetId:"asset-"+subjectId,sourceNode:{projectId:"canvas-"+id,nodeId:"n"},selection:{mode:"node_selection"},provides:["identity"],defaultFor:["identity"],retain:[],exclude:[],applicableState:{}}]};
        const sceneSub={id:"scene-"+id,kind:"scene",entityRef:{ownerKind:"episode",ownerId:id,kind:"scene",id:"SCENE-"+id},pictureBindings:[{id:"spb",assetId:"asset-scene-"+id,sourceNode:{projectId:"canvas-"+id,nodeId:"s"},selection:{mode:"node_selection"},provides:["environment"],defaultFor:["environment"],retain:[],exclude:[],applicableState:{}}]};
        const source:any={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,background_music_enabled:false,ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
            script_scenes:[{id:"sc",scene_id:"scene-"+id,scene_name:"龙宫密室",text:"x"}],asset_plan:[],character_registry:[{id:"CHAR-"+subjectId,name:"陆沉"}],scene_registry:[{id:"SCENE-"+id,name:"龙宫密室"}],subject_registry:[subject,sceneSub],
            shots:[{id:"shot-"+id,source_scene_id:"scene-"+id,scene_id:"scene-"+id,timeline_id:"main",story_order:0,duration_frames:48,visual:"x",camera:{framing:"MS"},subject_usages:[{subjectId,presentation:"visible",pictureBindingIds:["pb"],referencePurpose:["identity"],continuityFactIds:[],stateRequirements:[]},{subjectId:"scene-"+id,presentation:"state_context",pictureBindingIds:[],referencePurpose:["environment"],continuityFactIds:[],stateRequirements:[]}],keyframes:[],utterance_refs:[]}],
            segments:[{id:targetId,timeline_id:"main",shot_ids:["shot-"+id],mode:"Ref2VA"}],utterances:[]};
        const draft=emptyEpisodeProduction();draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,boundaries:[],assets:{},shotInputs:{}} as any;
        const segments=[{id:"phys-"+id,duration:4,taskMode:"ref2va",productionClipProjection:{targetId},prompt:"<Picture 1> <Picture 2>",referenceBindings:[
            {id:"r-scene-"+id,assetId:"asset-scene-"+id,subjectId:"scene-"+id,pictureBindingId:"spb",picturePurpose:["environment"],storageKey:"image:scene",role:"scene",usage:"reference",mediaType:"image",enabled:true,label:"龙宫密室",tags:[],mediaBinding:"fixed_archive"},
            {id:"r-char-"+id,assetId:"asset-"+subjectId,subjectId,pictureBindingId:"pb",picturePurpose:["identity"],storageKey,role:"character_identity",usage:"reference",mediaType:"image",enabled:true,label,tags:[],mediaBinding:"fixed_archive"},
        ]}];
        db.createCanvasProject({id:"canvas-"+id,title:id,nodes:[{id:"h3",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:id,segments}}],connections:[]});
        db.upsertDramaEpisode({id,dramaId:"drama-cn",episodeNumber:num,title,synopsis:"",sourceText:"原文"+id,canvasId:"canvas-"+id,createdAt:now,updatedAt:now});
        db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run(id,1,JSON.stringify(withoutDirectorProjection(draft)),0,now);
        return targetId;
    };
    const t1=makeEpisode("ep1",1,"第一集：降妖系统已绑定","sub-a","陆沉 · image.png（裁剪）","image:luchen-a","target-a");
    const t2=makeEpisode("ep2",2,"第二集：澜河祭夜","sub-b","陆沉","image:luchen-b","target-b");
    db.db.prepare("INSERT INTO clip_video_versions(episode_id,version,clip_id,segment_id,title,storage_key,source,kind,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("ep1",1,"target-a","phys-ep1","v1","video:v1","take","video",media["video:v1"],now,now);

    const migration=new FolderMigrationService(db,new EpisodeProductionService(db,undefined,tmp));
    const preview=migration.preview("drama-cn");
    assert.deepEqual(preview.blocking,[],JSON.stringify(preview.blocking));
    assert.ok(preview.warnings.some(w=>/同名资产已合并/.test(w.message)),JSON.stringify(preview.warnings));
    const destination=path.join(tmp,"out");
    const copied=migration.copy("drama-cn",undefined,preview.planHash,destination);
    assert.equal(copied.sourceUnchanged,true);
    const folder=readFolderProject(destination);
    assert.deepEqual(folder.project.episodes,["01-降妖系统已绑定","02-澜河祭夜"]);
    const luchen=Object.values(folder.assets).find(a=>a.name==="陆沉"&&a.kind==="character");
    assert.ok(luchen,"merged 陆沉 asset exists");
    assert.equal(luchen!.id,"陆沉");
    assert.deepEqual((luchen as any).legacySubjectIds?.sort(),["sub-a","sub-b"]);
    assert.equal(Object.keys(luchen!.looks).length,2);
    const lookNames=Object.values(luchen!.looks).map((l:any)=>l.name).sort();
    assert.deepEqual(lookNames,["肖像","肖像-2"]);
    const refs=resolveFolderReferences(folder);
    assert.equal(refs.length,2);
    const byEpClip=Object.fromEntries(refs.map(r=>[r.episodeId+"/"+r.clipId,r.references.map(x=>x.sha256)]));
    assert.deepEqual(byEpClip["01-降妖系统已绑定/clip-01"],[media["image:scene"],media["image:luchen-a"]]);
    assert.deepEqual(byEpClip["02-澜河祭夜/clip-01"],[media["image:scene"],media["image:luchen-b"]]);
    // different episodes keep different clip/episode ids and history
    const ep1=folder.episodes["01-降妖系统已绑定"];
    assert.equal(ep1.sceneRecords["01-龙宫密室"].clips[0].id,"clip-01");
    assert.ok(fs.existsSync(path.join(destination,"episodes/01-降妖系统已绑定/prompts/clip-01.md")));
    const history=readFolderHistory(folder,"01-降妖系统已绑定","clip-01");
    assert.equal(history.takes.length,1);
    assert.equal(migration.verify(destination).folderMatches,true);
});

test("older migration recovers only receipt-proven chapter ownership and leaves live source and history untouched",t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"folder-source-proof-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const project:any={project:{legacyDramaId:"show",legacyMigration:true},episodes:{a:{id:"a",legacyEpisodeId:"ep-a"},b:{id:"b",legacyEpisodeId:"ep-b"},c:{id:"c",legacyEpisodeId:"ep-c",sourceText:"edited"}},inputHashes:{"story/chapters/000008-eight.md":"current-edited", "story/chapters/000002-two.md":"current"}};
    const archive=new Map<string,{text:string;sha256:string}>();
    const put=(file:string,value:unknown)=>{const text=JSON.stringify(value),row={text,sha256:createHash("sha256").update(text).digest("hex")};archive.set(file,row);return row.sha256;};
    const chapters=".canvas/migration/chapters.json",a=".canvas/migration/a/episode.json",b=".canvas/migration/b/episode.json";
    const files={
        [chapters]:put(chapters,[{id:"two",chapterIndex:2,dramaId:"show",title:"Second",sourceFormat:"novel",body:"old 2"},{id:"eight",chapterIndex:8,dramaId:"show",title:"Eighth",sourceFormat:"script",body:"old 8"}]),
        [a]:put(a,{id:"ep-a",dramaId:"show",chapterIds:["eight"]}),[b]:put(b,{id:"ep-b",dramaId:"show",chapterIds:[],sourceText:"独立原文",sourceFormat:"storyboard"}),
    };
    const manifest={formatVersion:1,mode:"independent-copy",dramaId:"show",episodeIds:["ep-a","ep-b","ep-c"],files};put("migration.json",{...manifest,receiptHash:folderExecutionHash(manifest)});
    const read=(file:string)=>{const row=archive.get(file);if(!row)throw Error("missing");return row;};
    const recovered=recoverMigratedEpisodeSources(project,read);
    assert.deepEqual(recovered.a,{sourceChapterFiles:[{file:"story/chapters/000008-eight.md",no:8,title:"Eighth",sourceFormat:"script"}]});
    assert.deepEqual(recovered.b,{sourceText:"独立原文",sourceFormat:"storyboard"});assert.equal(recovered.c,undefined);
    put(a,{id:"ep-a",dramaId:"show",chapterIds:["two"]});
    assert.equal(recoverMigratedEpisodeSources(project,read).a,undefined);
    assert.deepEqual(recoverMigratedEpisodeSources(project,read).b,recovered.b);
    put("migration.json",{...manifest,receiptHash:"tampered"});assert.equal(Object.keys(recoverMigratedEpisodeSources(project,read)).length,0);
});

import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import express from "express";
import { BackendDatabase } from "../db.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { EpisodeProductionService } from "../drama/production.js";
import { directorHash,withoutDirectorProjection } from "../drama/director.js";
import { archiveClipShots } from "../drama/history-clip-inputs.js";
import { readEpisodeMediaReconciliation } from "../drama/episode-media-reconciliation.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { createStores } from "../stores/index.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";

const sha=(bytes:string|Buffer)=>createHash("sha256").update(bytes).digest("hex");
const now="2026-01-01T00:00:00Z";
const owner={productionOwnerId:"ep",productionOwnerKind:"episode"};
function fixture(t:TestContext) {
    const dir=mkdtempSync(join(tmpdir(),"f24-media-reconciliation-"));
    const db=new BackendDatabase(join(dir,"db.sqlite"));
    t.after(()=>{db.close();rmSync(dir,{force:true,recursive:true});});
    db.upsertCanvasFolder({id:"drama",name:"Fixture",isDrama:true,createdAt:now});
    const ids=["kept","changed","lost-selection","new-target","tampered","legacy","duplicate","take","prompt-changed"];
    const source={version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,background_music_enabled:false,
        ledger:{contract_version:2,facts:[],timelines:[{id:"main",start_frame:0}],initial:[],events:[],requirements:[],coverage:[]},
        script_scenes:[{id:"sc",scene_id:"env",scene_name:"Location",text:"Original"}],asset_plan:[],scene_registry:[],character_registry:[],subject_registry:[],
        shots:ids.map((id,i)=>({id:"shot-"+id,title:"Scene",duration_frames:96,story_order:i,timeline_id:"main",source_scene_id:"sc",scene_id:"env",
            visual:"Walking "+id,action:"Walk",subject_usages:[],keyframes:[],utterance_refs:[]})),
        segments:ids.map(id=>({id,timeline_id:"main",shot_ids:["shot-"+id],mode:"T2V"})),utterances:[]};
    const original=structuredClone(source);
    original.segments.find(s=>s.id==="new-target")!.id="retired";
    original.shots.find(s=>s.id==="shot-changed")!.action="Original action";
    const files:Record<string,string>={};
    const archive=(key:string,digest=true,mimeType="video/mp4")=>{
        const bytes=Buffer.from("artifact:"+key),filePath=join(dir,key.replace(":","-"));
        writeFileSync(filePath,bytes);files[key]=filePath;
        db.upsertMediaFile({storageKey:key,filePath,mimeType,bytes:bytes.length,width:16,height:8,durationMs:4000,createdAt:now,...(digest?{sha256:sha(bytes)}:{})});
        return {storageKey:key,mimeType,...(digest?{sha256:sha(bytes)}:{})};
    };
    const freshClip=(id:string)=>({id:"physical-"+id,productionClipProjection:{targetId:id,sourceHash:directorHash(source)},
        sourceShotId:"shot-"+id,duration:4,prompt:"A person walks.",status:"success",taskMode:"t2v",storyboardModeEnabled:true,
        storyboardShots:[{id:"shot-"+id,duration:4}],referenceBindings:[]}) as Record<string,any>;
    const generation=(targetId:string,nodeId="h3",physicalId="physical-"+targetId,options:{scope?:boolean;claim?:string;frozen?:boolean;digest?:boolean;shotSource?:typeof source;key?:string;taskId?:string}={})=>{
        const output=archive(options.key||"video:"+targetId,options.digest!==false);
        const task=db.createTask(options.taskId||"task-"+targetId,"canvas-video",{projectId:"canvas",nodeId,segmentId:physicalId},{});
        db.updateTask(task.id,{status:"succeeded",result:{media:[output]}});
        const frozenSource=options.shotSource||original;
        const snapshot=options.frozen===false?undefined:archiveClipShots(frozenSource,{id:options.claim||targetId,shotIds:frozenSource.segments.find(s=>s.id===(options.claim||targetId))?.shot_ids||[]});
        const log=db.createGenerationLog({projectId:"canvas",nodeId,segmentId:physicalId,runtimeTaskId:task.id,status:"success",platform:"tela",
            references:[],inputCounts:{},startedAt:now,durationMs:1000,outputs:[output],params:{submission:{...(snapshot?{shotSnapshot:snapshot,shotSnapshotSourceHash:directorHash(frozenSource)}:{}),
                ...(options.scope===false?{}:{numbering:{segmentId:options.claim||targetId}}),authoredPrompt:"A person walks."}}});
        return {output,log,task};
    };
    const generateClip=(id:string,options:Parameters<typeof generation>[3]={})=>{
        const g=generation(id,"h3","physical-"+id,options);
        return {...freshClip(id),result:"/media/"+g.output.storageKey,resultStorageKey:g.output.storageKey,generationLogId:g.log.id,
            results:[{...g.output,generationLogId:g.log.id,taskId:g.task.id}]};
    };
    const kept=generateClip("kept");
    archive("image:ref",true,"image/png");
    kept.referenceBindings=[{id:"ref",assetId:"ref",label:"Ref",role:"other",enabled:true,usage:"reference",
        mediaType:"image",mediaBinding:"fixed_archive",storageKey:"image:ref",mimeType:"image/png"}];
    kept.taskMode="ref2va";
    // Known same-formal-ID change in frozen content, no stale flag needed.
    const changed=generateClip("changed");
    const corrupt=generateClip("tampered");
    const legacy=generateClip("legacy",{digest:false,frozen:false,scope:false});
    const promptChanged=generateClip("prompt-changed");
    const duplicate=freshClip("duplicate");
    const lost=freshClip("lost-selection");
    const retired=generation("retired","history-node","physical-retired");
    const unknown=generation("unknown-matching-physical-id","removed-node","physical-new-target",{scope:false,frozen:false});
    const retiredClip={...freshClip("retired"),resultStorageKey:retired.output.storageKey,generationLogId:retired.log.id,
        results:[{...retired.output,generationLogId:retired.log.id,taskId:retired.task.id}]};
    const final=archive("video:final");
    const takeArtifact=archive("video:take-edit"),take={...freshClip("take"),resultStorageKey:takeArtifact.storageKey,
        archivedResultOrigin:{source:"take",adoptedVersion:2,sha256:takeArtifact.sha256,storageKey:takeArtifact.storageKey},
        results:[{storageKey:takeArtifact.storageKey}],inputOutdated:true};
    const draft=emptyEpisodeProduction();
    draft.director={schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"test",runtimeId:"test",version:"test"},
        source,sourceHash:directorHash(source),artifacts:[],modules:{},unresolved:[],executionAuthorized:false,workflow:{
            finalResource:{storageKey:final.storageKey,stale:false,at:now,clipManifest:{version:1,clips:[{targetId:"retired",nodeId:"history-node",segmentId:"physical-retired",
                storageKey:retired.output.storageKey,generationLogId:retired.log.id,duration:4}]}}
        },boundaries:[],assets:{},shotInputs:Object.fromEntries(source.shots.map(s=>[s.id,{keyframePolicy:"none",assetIds:[]}]))} as any;
    const nodes=[{id:"h3",type:"minimax-h3:video",metadata:{...owner,segments:[kept,changed,lost,freshClip("new-target"),corrupt,legacy,duplicate,take,promptChanged]}},
        {id:"ambiguous",type:"minimax-h3:video",metadata:{...owner,segments:[{...duplicate,id:"second-physical-duplicate"}]}},
        {id:"history-node",type:"minimax-h3:video",metadata:{...owner,productionArchiveLabel:"Before edit",segments:[retiredClip]}},
        {id:"foreign",type:"minimax-h3:video",metadata:{...owner,productionOwnerId:"other",segments:[{id:"foreign-physical",resultStorageKey:archive("video:other").storageKey,productionClipProjection:{targetId:"kept"}}]}}];
    db.createCanvasProject({id:"canvas",title:"Fixture",nodes,connections:[]});
    db.upsertDramaEpisode({id:"ep",dramaId:"drama",episodeNumber:7,title:"Episode",synopsis:"",sourceText:"Original",canvasId:"canvas",createdAt:now,updatedAt:now});
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run("ep",7,JSON.stringify(withoutDirectorProjection(draft)),3,now);
    db.db.prepare("INSERT INTO clip_video_versions(episode_id,version,clip_id,segment_id,storage_key,source,kind,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run("ep",2,"take","physical-take",takeArtifact.storageKey,"take","video",takeArtifact.sha256!,now,now);
    db.db.prepare("INSERT INTO clip_release_selections(episode_id,version,clip_id,segment_id,storage_key,source,generation_log_id,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .run("ep",1,"retired","physical-retired",retired.output.storageKey,"pipeline",retired.log.id,now);
    db.db.prepare("INSERT INTO clip_release_selections(episode_id,version,clip_id,segment_id,storage_key,source,generation_log_id,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .run("ep",1,"lost-selection","physical-retired",retired.output.storageKey,"pipeline","different-receipt",now);
    // The fixture's initial fingerprint is derived by the same authoritative
    // planner as generation. Use genuine cache format, not a stubbed state.
    const planner=new H3RunPlanner(createStores(db));
    for(const id of ["kept","prompt-changed"]) {
        const proof=planner.confirmableOutput(db.getCanvasProject("canvas")!,"h3","physical-"+id);
        assert.ok(proof,"fixture fingerprint for "+id);
        db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-"+id,patch:{cacheFingerprint:proof.fingerprint}}],{runtimeWrite:true});
    }
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-prompt-changed",patch:{prompt:"A person sits."}}],{runtimeWrite:true});
    writeFileSync(files["video:tampered"],Buffer.alloc(Buffer.byteLength("artifact:video:tampered")));
    const service=new EpisodeProductionService(db,undefined,dir);
    const state=()=>({project:db.getCanvasProject("canvas"),production:db.db.prepare("SELECT * FROM episode_productions").all(),episode:db.getDramaEpisode("ep"),
        takes:db.db.prepare("SELECT * FROM clip_video_versions").all(),releases:db.db.prepare("SELECT * FROM clip_release_selections").all(),
        tasks:db.listTasks(),logs:db.listGenerationLogs({projectId:"canvas"}),media:db.listMediaFiles()});
    return {db,service,state,files,retired,unknown,source,draft,archive,generation,dir};
}

test("F24 current, changed, missing, ambiguous and retired receipts are distinct; no matching by name/physical ID/file alone",t=>{
    const f=fixture(t),before=f.state(),r=readEpisodeMediaReconciliation(f.service,"ep",true);
    const clips=Object.fromEntries(r.clips.map(c=>[c.targetId,c]));
    assert.equal(clips.kept.state,"reusable",JSON.stringify(clips.kept));
    assert.equal(clips.changed.state,"outdated");
    assert.equal(clips.changed.reason,"frozen_shots_changed");
    assert.equal(clips["prompt-changed"].state,"needs_review");
    assert.equal(clips["new-target"].state,"missing_selection");
    assert.equal(clips["lost-selection"].state,"missing_selection");
    assert.equal(clips.duplicate.reason,"ambiguous_projection");
    assert.equal(clips.tampered.state,"needs_review");
    assert.equal(clips.tampered.archive?.state,"invalid");
    assert.equal(clips.legacy.state,"needs_review");
    assert.equal(clips.take.state,"outdated");
    assert.equal(clips.take.provenance?.state,"adopted_verified");
    const logs=r.history!.filter(h=>h.source==="generation_log");
    assert.equal(logs.find(h=>h.receiptId===f.retired.log.id)?.state,"retired");
    assert.equal(logs.find(h=>h.receiptId===f.unknown.log.id)?.state,"unknown");
    assert.equal(logs.find(h=>h.receiptId===f.unknown.log.id)?.reviewCandidate,undefined);
    assert.ok(!r.history!.some(h=>h.storageKey==="video:other"));
    assert.deepEqual(r.candidates,[{targetId:"new-target",evidence:"same_frozen_shots",inputComparison:"not_proven",
        oldTargetId:"retired",storageKey:f.retired.output.storageKey,generationLogId:f.retired.log.id}]);
    assert.ok(r.history!.some(h=>h.source==="final_manifest"&&h.state==="retired"));
    assert.equal(r.final.manifestComparison,"unverified");
    assert.equal(r.final.archive?.state,"verified");
    assert.equal(r.final.verified,false);
    assert.equal(r.mediaSubmitted,false);
    assert.deepEqual(f.state(),before);
});

test("F24 reconciliation is exposed as one read-only HTTP/CLI request (details optional), malformed flags rejected",async t=>{
    const f=fixture(t),app=express();
    app.use(express.json());registerDramaProductionRoutes(app,f.service);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const base="http://127.0.0.1:"+(server.address() as any).port;
    const call=async(query="")=>{const response=await fetch(base+"/drama/episodes/ep/production/media-reconciliation"+query);return {status:response.status,body:await response.json()};};
    const before=f.state(),summary=await call();assert.equal(summary.status,200,JSON.stringify(summary.body));
    assert.equal(summary.body.reconciliation.history,undefined);
    const detail=await call("?detail=true");assert.equal(detail.status,200,JSON.stringify(detail.body));
    assert.ok(detail.body.reconciliation.history.length>0);
    assert.equal((await call("?detail=wrong")).status,400);
    assert.equal((await call("?unknown=1")).status,400);
    const {stdout}=await promisify(execFile)(process.execPath,["--import","tsx","../canvas-agent/src/canvas-cli.ts","episode","reconcile-media","--episode","ep","--details"],
        {env:{...process.env,INFINITE_CANVAS_BACKEND_URL:base,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"},cwd:process.cwd(),maxBuffer:2*1024*1024});
    const cli=JSON.parse(stdout);assert.deepEqual(cli,detail.body);
    assert.deepEqual(f.state(),before);
});

test("F24 a verified catalog hash cannot hide corrupted reference bytes or contradictory release/target receipts",t=>{
    const f=fixture(t);
    const read=()=>readEpisodeMediaReconciliation(f.service,"ep",true);
    const kept=()=>read().clips.find(c=>c.targetId==="kept")!;
    assert.equal(kept().state,"reusable");
    writeFileSync(f.files["image:ref"],Buffer.alloc(Buffer.byteLength("artifact:image:ref")));
    assert.notEqual(kept().state,"reusable");
    writeFileSync(f.files["image:ref"],"artifact:image:ref");
    assert.equal(kept().state,"reusable");
    // A second release asserts the same old log/physical address/digest belongs
    // to a different formal ID. Never suggest remapping that contradiction.
    f.db.db.prepare("INSERT INTO clip_release_selections(episode_id,version,clip_id,segment_id,storage_key,source,generation_log_id,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .run("ep",2,"new-target","physical-retired",f.retired.output.storageKey,"pipeline",f.retired.log.id,now);
    const before=f.state(),r=read();
    assert.equal(r.candidates.length,0);
    const log=r.history!.find(h=>h.source==="generation_log"&&h.receiptId===f.retired.log.id)!;
    assert.equal(log.state,"unknown");
    assert.equal(log.reason,"conflicting_formal_targets");
    assert.deepEqual(f.state(),before);
});

test("F24 producer receipts without their own SHA cannot attest to historical bytes after catalog and file replacement",t=>{
    const f=fixture(t);
    const clip=()=>readEpisodeMediaReconciliation(f.service,"ep",true).clips.find(c=>c.targetId==="kept")!;
    assert.equal(clip().state,"reusable");
    const selected=clip() as {storageKey:string;generationLogId:string};
    const log=f.db.getGenerationLog(selected.generationLogId)!;
    const output={storageKey:selected.storageKey,mimeType:"video/mp4"};
    f.db.updateGenerationLog(log.id,{outputs:[output]});
    f.db.updateTask(log.runtimeTaskId!,{result:{media:[output]},outputs:[]});
    assert.equal(clip().state,"needs_review");
    const replacement=Buffer.alloc(Buffer.byteLength("artifact:"+selected.storageKey),9);
    writeFileSync(f.files[selected.storageKey],replacement);
    const media=f.db.getMediaFile(selected.storageKey)!;
    f.db.upsertMediaFile({...media,sha256:sha(replacement)});
    const after=clip();
    assert.equal(after.state,"needs_review");
    assert.equal(after.reason,"producer_unverified");
    assert.equal(after.archive?.state,"verified"); // file still matches the current catalog
});

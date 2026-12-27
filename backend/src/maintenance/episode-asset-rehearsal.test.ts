import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { ensureProductionCanvas } from "../drama/production-canvas.js";
import { sourceOf } from "../canvas/drama-asset-library.js";
import { initializeDirector } from "../drama/production-edit/source.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { directorHash, withoutDirectorProjection } from "../drama/director.js";
import { fileHash } from "./shared-identity-plan.js";
import { businessHash } from "./shared-identity-rehearsal.js";
import { compressStoredJsonText,decodeStoredJson } from "../json-storage.js";
import { readRawProject } from "../stores/canvas-project-storage.js";
const script=fileURLToPath(new URL("./episode-asset-rehearsal.ts",import.meta.url));
const scope="drama";
function fixture(t:test.TestContext){
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"ep-migration-"));
    const source=path.join(tmp,"source.sqlite"),workspace=path.join(tmp,"copy"),mediaRoot=path.join(tmp,"media");fs.mkdirSync(mediaRoot);
    const db=new BackendDatabase(source);db.db.exec("PRAGMA wal_autocheckpoint=0");
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    db.upsertCanvasFolder({id:scope,name:"测试剧",createdAt:"now",isDrama:true});
    const shared=ensureProductionCanvas(db,"shared-assets",scope).project.id;
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/0AAAAASUVORK5CYII=","base64");
    const media=path.join(mediaRoot,"image.png");fs.writeFileSync(media,png);
    const img={id:"one",storageKey:"image:one",mimeType:"image/png",url:"/media/image.png",width:1,height:1};
    db.upsertMediaFile({storageKey:img.storageKey,filePath:media,mimeType:img.mimeType,bytes:png.length,width:1,height:1,durationMs:null,createdAt:"now",sha256:fileHash(media)});
    db.applyCanvasProjectOperations(shared,undefined,[{type:"add_node",id:"source",nodeType:"character",title:"医生",position:{x:0,y:0},metadata:{characterName:"医生",characterDescription:"白衣",characterImages:[img],characterPrimaryIndex:0}}],{runtimeWrite:true});
    const tuple=sourceOf(db.listSharedAssetRecordsForProject(shared).find(a=>sourceOf(a)?.sourceNodeId==="source")!)!;
    let episodeNumber=0;const seed=(id:string,mode:string)=>{
        const canvas="canvas-"+id;
        db.createCanvasProject({id:canvas,nodes:[],connections:[]});
        db.upsertDramaEpisode({id,dramaId:scope,episodeNumber:++episodeNumber,title:id,synopsis:"",canvasId:canvas});
        const md:any={productionEntity:{ownerKind:"episode",ownerId:id,kind:"character",entityId:"doctor"},characterName:"医生",characterDescription:"白衣"};
        if(mode!=="name"&&mode!=="independent")md.sharedAssetReference={...tuple,writeThrough:true};
        const plan={id:"local",kind:"character",asset_name:mode==="independent"?"护士":"医生",entity_id:"doctor",version:"v1",description:"白衣",purpose:"角色",depends_on:[],status:"planned",canvas_scope:"episode"};
        db.applyCanvasProjectOperations(canvas,undefined,[{type:"add_node",id:"node",nodeType:"character",title:plan.asset_name,metadata:md,position:{x:100,y:20},width:240,height:320}],{runtimeWrite:true});
        const draft=emptyEpisodeProduction();initializeDirector(draft,"原文");
        const director=draft.director!,s=director.source as Record<string,any>;
        s.asset_plan=[plan];s.character_registry=[{id:"doctor",name:plan.asset_name,appearance:"白衣"}];s.asset_cards=[{id:"local",asset_id:"local",asset_kind:"character",asset_version:"v1",prompt:"白衣",references:[]}];
        s.subject_registry=[{id:"subject",kind:"character",entityRef:{ownerKind:"episode",ownerId:id,kind:"character",id:"doctor"},pictureBindings:[{id:"picture",assetId:"local",sourceNode:{projectId:canvas,nodeId:"node"},selection:mode==="pinned"?{mode:"selected_result",resultId:"one"}:{mode:"node_selection"},provides:["identity"],retain:[],exclude:[],applicableState:{},defaultFor:["identity"]}]}];
        director.assets.local={version:"v1",status:"planned",nodeId:"node"};director.sourceHash=directorHash(s);
        const snapshot=JSON.stringify(withoutDirectorProjection(draft));
        db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at,archived_at) VALUES(?,?,?,?,?,?,?)")
            .run(id,1,mode==="compressed"?compressStoredJsonText(snapshot):snapshot,mode==="published"?snapshot:null,mode==="published"?1:0,"now",mode==="frozen"?"now":null);
        if(mode==="busy")db.createTask("task","canvas-image",{projectId:canvas,nodeId:"node"},{projectId:canvas,nodeId:"node"});
        if(mode==="active-batch")db.db.prepare("INSERT INTO episode_production_runs(episode_id,version,status,plan_json,updated_at) VALUES(?,1,'paused','{}','now')").run(id);
        if(mode==="multiple"){
            const raw=readRawProject(db.db,canvas)!.nodes![0] as any;
            raw.metadata.characterImages=[img,{...img,id:"second"}];
            db.db.prepare("UPDATE canvas_nodes SET node_json=? WHERE project_id=? AND node_id='node'").run(JSON.stringify(raw),canvas);
        }
    };
    for(const [id,mode] of [["exact","proof"],["same-name","name"],["independent","independent"],["frozen","frozen"],["published","published"],["busy","busy"],["active-batch","active-batch"],["pinned","pinned"],["multiple","multiple"],["compressed","compressed"]])seed(id,mode);
    // Drain the initial source setup receipt in this isolated test fixture only.
    db.db.exec("DELETE FROM shared_asset_projection_outbox");
    const run=(...args:string[])=>spawnSync(process.execPath,["--import","tsx",script,...args],{encoding:"utf8",cwd:path.join(path.dirname(script),"../.."),env:{...process.env,INFINITE_CANVAS_DATA_DIR:path.join(tmp,"cli-config")}});
    const prep=()=>{const p=run("prepare","--db",source,"--workspace",workspace,"--drama",scope,"--media-root",mediaRoot);assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout.trim());};
    return {tmp,source,workspace,mediaRoot,media,db,tuple,run,prep};
}
test("CLI copy-only rehearsal: exact candidate adopts via formal edit, rejects all unsafe candidates, independent/archive/history/original and media unchanged",t=>{
    const f=fixture(t),before=businessHash(f.db.db),dbHash=fileHash(f.source),walHash=fileHash(f.source+"-wal"),mediaHash=fileHash(f.media);
    const p=f.prep(),plan=JSON.parse(fs.readFileSync(path.join(f.workspace,"plan.json"),"utf8"));
    assert.deepEqual(plan.actions.map((a:any)=>a.episodeId),["exact","compressed"],JSON.stringify(plan.reports));
    const args=["--workspace",f.workspace,"--drama",scope,"--expect-hash",p.planHash,"--backup",p.backupHash];
    const result=f.run("apply",...args);assert.equal(result.status,0,result.stderr);
    const copy=new DatabaseSync(path.join(f.workspace,"applied.sqlite"),{readOnly:true});
    try{
        const row=copy.prepare("SELECT revision,draft_json FROM episode_productions WHERE episode_id='exact'").get()!;
        const draft=JSON.parse(String(row.draft_json)),old=JSON.parse(String(f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='exact'").get()!.draft_json));
        assert.equal(row.revision,2);assert.deepEqual(draft.director.source.asset_plan[0],{...old.director.source.asset_plan[0],sharedSource:f.tuple});
        assert.deepEqual(draft.director.source.subject_registry,old.director.source.subject_registry);
        assert.deepEqual(copy.prepare("SELECT * FROM episode_productions WHERE episode_id NOT IN ('exact','compressed') ORDER BY episode_id").all(),f.db.db.prepare("SELECT * FROM episode_productions WHERE episode_id NOT IN ('exact','compressed') ORDER BY episode_id").all());
        const compressedBefore=f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='compressed'").get()!.draft_json;
        assert.ok(compressedBefore instanceof Uint8Array);
        const compressedAfter=copy.prepare("SELECT revision,draft_json FROM episode_productions WHERE episode_id='compressed'").get()!;
        assert.equal(compressedAfter.revision,2);
        const expectedCompressed=decodeStoredJson<any>(compressedBefore).director.source;
        expectedCompressed.asset_plan[0].sharedSource=f.tuple;
        assert.deepEqual(decodeStoredJson<any>(compressedAfter.draft_json).director.source,expectedCompressed);
        assert.equal(copy.prepare("SELECT count(*) n FROM episode_production_operations WHERE episode_id='exact'").get()!.n,1);
        const raw=readRawProject(copy,"canvas-exact")!.nodes!;assert.equal(raw.length,1);assert.equal((raw[0] as any).id,"node");
        assert.deepEqual((raw[0] as any).position,{x:100,y:20});
        assert.deepEqual(copy.prepare("SELECT * FROM media_files").all(),f.db.db.prepare("SELECT * FROM media_files").all());
    }finally{copy.close();}
    assert.equal(JSON.parse(f.run("apply",...args).stdout).status,"already-applied");
    assert.equal(f.run("apply",...args,"--db",f.source).status,1);
    assert.equal(JSON.parse(f.run("rollback",...args).stdout).status,"restored-copy");
    const restored=new DatabaseSync(path.join(f.workspace,"restored.sqlite"),{readOnly:true});try{assert.equal(businessHash(restored),before);}finally{restored.close();}
    assert.equal(businessHash(f.db.db),before);assert.equal(fileHash(f.source),dbHash);assert.equal(fileHash(f.source+"-wal"),walHash);assert.equal(fileHash(f.media),mediaHash);
});
test("changed plan or media and foreign workspace rejected without exposing an applied copy",t=>{
    const f=fixture(t),p=f.prep(),args=["--workspace",f.workspace,"--drama",scope,"--expect-hash",p.planHash,"--backup",p.backupHash];
    const planFile=path.join(f.workspace,"plan.json"),original=fs.readFileSync(planFile,"utf8"),plan=JSON.parse(original);
    plan.actions[0].assetId="bogus";fs.writeFileSync(planFile,JSON.stringify(plan));
    assert.equal(f.run("apply",...args).status,1);
    fs.writeFileSync(planFile,original);fs.appendFileSync(f.media,"changed");
    const applied=f.run("apply",...args);assert.equal(applied.status,1,applied.stdout);
    assert.match(applied.stderr,/stale/i);assert.equal(fs.existsSync(path.join(f.workspace,"applied.sqlite")),false);
});

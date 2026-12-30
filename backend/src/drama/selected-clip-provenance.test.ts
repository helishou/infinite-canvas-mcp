import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { BackendDatabase } from "../db.js";
import { canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { applyMediaInheritance, previewMediaInheritance } from "./clip-inheritance.js";
import { selectedClipProvenance } from "./selected-clip-provenance.js";
import { resolveSelectedFinalSelection } from "./final-composer.js";
import { finalClipManifest } from "./final-compose-guards.js";

const now = "2026-12-30T00:00:00Z";
const sha = (value: string|Buffer) => createHash("sha256").update(value).digest("hex");
function fixture(t: import("node:test").TestContext) {
    const dir=mkdtempSync(join(tmpdir(),"f16-final-")), db=new BackendDatabase(join(dir,"db.sqlite"));
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
    db.upsertCanvasFolder({id:"drama",name:"Drama",isDrama:true,createdAt:now});
    db.upsertCanvasFolder({id:"foreign",name:"Foreign",isDrama:true,createdAt:now});
    function snapshot(ids:string[]) {
        const source={version:2,prompt_assembly:{version:2},shots:ids.map(id=>({id:"shot-"+id,duration_frames:96})),segments:ids.map(id=>({id,shot_ids:["shot-"+id],duration:4,mode:"Ref2VA"}))};
        return {director:{source,sourceHash:sha(canonicalProduction(source)),workflow:{}},clipGroups:ids.map(id=>({id,nodeId:"node-dest",segmentId:"physical-"+id}))};
    }
    function episode(id:string,idx:number,ids:string[],dramaId="drama"){
        db.createCanvasProject({id:"c-"+id,nodes:[],connections:[]});
        db.upsertDramaEpisode({id,dramaId,episodeNumber:idx,title:id,synopsis:"",canvasId:"c-"+id});
        db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)")
            .run(id,1,JSON.stringify(snapshot(ids)),1,now);
    }
    episode("orig",1,["kept"]);
    episode("dest",2,["moved","local"]);
    episode("external",1,["irrelevant"],"foreign");
    db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("orig",4,"director",JSON.stringify(snapshot(["kept","moved","local"])),"{}",now);
    function archive(key:string,durationMs:number) {
        const filePath=join(dir,key.replace(":","-")),content=Buffer.from("sample:"+key);
        const digest=sha(content);
        writeFileSync(filePath,content);db.upsertMediaFile({storageKey:key,filePath,mimeType:"video/mp4",bytes:content.length,width:16,height:8,durationMs,createdAt:now,sha256:digest});
        return {storageKey:key,sha256:digest,mimeType:"video/mp4",filePath};
    }
    function generated(id:string,sourceEpisodeId:string,durationMs:number) {
        const {filePath,...output}=archive("video:"+id,durationMs);
        const projectId="c-"+sourceEpisodeId,nodeId="node-"+sourceEpisodeId,segmentId="physical-"+id;
        const task=db.createTask("task-"+id,"canvas-video",{projectId,nodeId,segmentId},{});
        const log=db.createGenerationLog({projectId,nodeId,segmentId,runtimeTaskId:task.id,status:"success",platform:"tela",
            references:[],inputCounts:{},startedAt:now,durationMs:1000,outputs:[output],params:{submission:{shotSnapshot:{targetId:id,shots:[{id:"shot-"+id}]}}}});
        db.updateTask(task.id,{status:"succeeded",result:{media:[output]}});
        return {id:"physical-"+id,productionClipProjection:{targetId:id},sourceShotId:"shot-"+id,status:"success",duration:4,
            prompt:"fixture",resultStorageKey:output.storageKey,generationLogId:log.id,inputOutdated:id==="moved",
            results:[{storageKey:output.storageKey,generationLogId:log.id,taskId:task.id}],filePath,sha256:output.sha256};
    }
    const moved=generated("moved","orig",4170),local=generated("local","dest",4321);
    const segment = (row: typeof moved) => { const {filePath,sha256,...clip}=row;return clip; };
    const node={id:"node-dest",type:"minimax-h3:video",metadata:{productionOwnerKind:"episode",productionOwnerId:"dest",segments:[segment(moved),segment(local)]}};
    // A historical split fixture already contains imported backend-owned node fields.
    const saveNodes = () => db.db.prepare("INSERT INTO canvas_nodes(project_id,node_id,ordinal,node_json) VALUES(?,?,?,?) ON CONFLICT(project_id,node_id) DO UPDATE SET node_json=excluded.node_json")
        .run("c-dest",node.id,0,JSON.stringify(node));
    saveNodes();
    const production={revision:1,draft:snapshot(["moved","local"])};
    const project=()=>({id:"c-dest",nodes:[node],connections:[]}) as any;
    const resolve=()=>resolveSelectedFinalSelection("dest",production,project(),db);
    const provenance=(clip:Record<string,any>,targetId:string)=>selectedClipProvenance(db,{episodeId:"dest",projectId:"c-dest",targetId,nodeId:node.id,segmentId:clip.id,clip});
    const recover=()=>{const input={sourceEpisodeId:"orig",sourceVersion:4};const p=previewMediaInheritance(db,"dest",input);assert.equal(p.blockedCount,0,JSON.stringify(p));return applyMediaInheritance(db,"dest",{...input,expectedPlanHash:p.planHash,operationId:"split-recovery"})};
    return { db, archive, production, project, resolve, provenance, recover, moved,local,node,saveNodes};
}

test("F16 exact receipt drives final selection, ordered durations and unchanged source logs; no valid grant no concat",async t=>{
    const f=fixture(t);
    const before=f.resolve();
    assert.equal(before.reason,"clips-unverified");
    assert.equal(before.diagnostics?.[0].state,"recoverable");
    assert.equal(before.diagnostics?.[0].reason,"inheritance_proof_required");
    assert.equal(before.diagnostics?.[1].state,"local_verified");
    f.recover();
    const result=f.resolve();
    assert.equal(result.reason,undefined,JSON.stringify(result));
    assert.deepEqual(result.clips.map(c=>c.duration),[4.17,4.321]);
    const manifest=finalClipManifest(result.clips);
    assert.equal(manifest.clips[0].generationLogId,f.moved.generationLogId);
    assert.equal(manifest.clips[0].inherited?.sourceEpisodeId,"orig");
    assert.equal(manifest.clips[0].inherited?.sha256,f.moved.sha256);
    assert.equal(manifest.clips[0].inherited?.operationId,"split-recovery");
    assert.equal(manifest.clips[1].inherited,undefined);
    assert.equal(f.db.getGenerationLog(f.moved.generationLogId)?.projectId,"c-orig");
    // Byte substitutions and receipt tampering after selection never pass.
    writeFileSync(f.moved.filePath,Buffer.alloc(Buffer.byteLength("sample:video:moved")));
    const invalid=f.resolve();
    assert.equal(invalid.reason,"clips-unverified");
    assert.equal(invalid.diagnostics?.[0].state,"rejected");
    writeFileSync(f.moved.filePath,"sample:video:moved");
    assert.equal(f.resolve().reason,undefined);
    f.db.db.prepare("DELETE FROM clip_media_inheritances").run();
    assert.equal(f.resolve().reason,"clips-unverified");
});

test("F16 refuses copied logs and laundering by clearing log fields, and never replaces a newly selected local take", t=>{
    const f=fixture(t);
    // A foreign storage key with cleared log fields is not a legacy upload.
    const copied=f.node.metadata.segments[0];
    copied.generationLogId="";
    copied.results=[];
    assert.equal(f.provenance(copied,"moved").reason,"generation_log_missing");
    copied.generationLogId="forged";
    copied.results=[{storageKey:copied.resultStorageKey,generationLogId:"forged",taskId:"unknown"}];
    assert.equal(f.provenance(copied,"moved").reason,"generation_log_missing");
    Object.assign(copied,{generationLogId:f.moved.generationLogId,results:f.moved.results});
    f.saveNodes();f.recover();
    // A sibling selected ID cannot claim a different destination target's grant.
    const wrong=f.provenance(f.node.metadata.segments[0],"local");
    assert.equal(wrong.eligible,false);
    assert.equal(f.provenance(f.node.metadata.segments[1],"local").state,"local_verified");
    const task=f.db.getTask(f.local.results[0].taskId)!;
    f.db.updateTask(task.id,{status:"succeeded",result:{media:[{storageKey:"video:other"}]}});
    assert.equal(f.provenance(f.node.metadata.segments[1],"local").reason,"generation_log_invalid");
});

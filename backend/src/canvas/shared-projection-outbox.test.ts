import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { startServer } from "../server.js";
import { sourceOf } from "./drama-asset-library.js";
import { compressStoredJsonText, decodeStoredJson } from "../json-storage.js";
import { claimSharedProjection, drainSharedProjections, runSharedProjectionClaim, startSharedProjectionWorker } from "./shared-projection-outbox.js";

function fixture(t: TestContext, ids = ["a"]) {
    const dir = mkdtempSync(path.join(tmpdir(),"canvas-project-outbox-")), file = path.join(dir,"fixture.db");
    let db = new BackendDatabase(file);
    t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
    db.upsertCanvasFolder({id:"drama",isDrama:true,name:"测试",createdAt:"now"});
    const saved = db.upsertAsset({ id:"role",kind:"character",dramaId:"drama",title:"初始",coverUrl:"",tags:[],folderId:null,note:null,
        source:"Canvas",metadata:{},data:{images:[{url:"/media/old",storageKey:"old"}]},createdAt:"now",updatedAt:"now" });
    const source = sourceOf(saved)!;
    for (const id of ids) {
        db.createCanvasProject({id,nodes:[],connections:[]});
        db.upsertDramaEpisode({id:"ep-"+id,dramaId:"drama",episodeNumber:ids.indexOf(id)+1,title:id,synopsis:"",fullPlot:"",canvasId:id,createdAt:"now",updatedAt:"now"});
        db.applyCanvasProjectOperations(id,undefined,[
            {type:"add_node",id:"ref",nodeType:"character",metadata:{sharedAssetReference:source}},
            {type:"add_node",id:"generator",nodeType:"config",metadata:{smart:true,characterReferences:{ref:{imageKeys:["old"]}}}},
        ]);
    }
    const edit = (key:string) => [{type:"update_node",id:source.sourceNodeId,metadata:{characterImages:[{url:"/media/"+key,storageKey:key}],characterPrimaryIndex:0}}];
    return { get db(){return db;}, file, source,edit, reopen() { db.close(); db = new BackendDatabase(file); },
        keys(id="a"){return (db.getCanvasProject(id)!.nodes as any[]).find(n => n.id === "generator").metadata.characterReferences.ref?.imageKeys;},
        count(){return Number(db.db.prepare("SELECT COUNT(*) AS n FROM shared_asset_projection_outbox").get()!.n);},
        hold(){db.db.exec("CREATE TRIGGER hold_projection AFTER INSERT ON shared_asset_projection_jobs BEGIN UPDATE shared_asset_projection_jobs SET due=9007199254740991 WHERE event_id=new.event_id AND target=new.target; END;");},
        release(){db.db.exec("DROP TRIGGER hold_projection; UPDATE shared_asset_projection_jobs SET due=0;");},
    };
}
const time = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));

test("HTTP source commit and receipt survive interrupted delivery; server startup projects without any subsequent edit", async t => {
    const f=fixture(t); f.hold();
    const config = {url:"http://127.0.0.1",token:"projection-fixture",port:0,origins:[] as string[]};
    const {app} = startServer(f.db,config), server=app.listen(0,"127.0.0.1");
    await new Promise<void>(res=>server.once("listening",res));
    const url = "http://127.0.0.1:"+(server.address() as {port:number}).port+"/canvas/projects/"+f.source.sourceProjectId+"/ops";
    const request = {method:"POST",headers:{authorization:"Bearer projection-fixture","content-type":"application/json"},
        body:JSON.stringify({operationId:"projection-source",operations:f.edit("new")})};
    try {
        const sent=await fetch(url,request); assert.equal(sent.status,200,await sent.text());
        const replay=await fetch(url,request); assert.equal((await replay.json() as any).duplicated,true);
    } finally {server.closeAllConnections();await new Promise<void>(res=>server.close(()=>res()));}
    assert.ok(f.count()>0); assert.deepEqual(f.keys(),["old"]);
    f.db.db.exec("DROP TRIGGER hold_projection; UPDATE shared_asset_projection_jobs SET due=0");
    f.reopen();
    assert.ok(f.db.db.prepare("SELECT 1 FROM canvas_command_receipts WHERE operation_id='projection-source'").get());
    const stop=startSharedProjectionWorker(f.db,()=>{}); try {
        for(let n=0;n<100 && f.count();n++) await time(20);
    } finally {stop();}
    assert.equal(f.count(),0); assert.deepEqual(f.keys(),["new"]);
    const rev=f.db.getCanvasProjectRevision("a"); assert.deepEqual(drainSharedProjections(f.db).commits,[]); assert.equal(f.db.getCanvasProjectRevision("a"),rev);
});

test("source and enqueue rollback together; rolled-back consumer writes do not announce success or advance a cursor", t=>{
    const f=fixture(t);
    f.db.db.exec("CREATE TRIGGER fail_enqueue BEFORE INSERT ON shared_asset_projection_outbox BEGIN SELECT RAISE(ABORT,'enqueue failed'); END;");
    const rev=f.db.getCanvasProjectRevision(f.source.sourceProjectId);
    assert.throws(()=>f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("bad"),{operationId:"rejected"}),/enqueue failed/);
    assert.equal(f.db.getCanvasProjectRevision(f.source.sourceProjectId),rev); assert.equal(f.count(),0);
    assert.equal(f.db.db.prepare("SELECT 1 FROM canvas_command_receipts WHERE operation_id='rejected'").get(),undefined);
    f.db.db.exec("DROP TRIGGER fail_enqueue; CREATE TRIGGER fail_ack BEFORE INSERT ON shared_asset_projection_cursors BEGIN SELECT RAISE(ABORT,'cursor write failed'); END;");
    const broadcasts:string[]=[];f.db.onCanvasCommit(c=>broadcasts.push(c.projectId));
    const result=f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("new"));
    assert.match(String(result.derivedSyncError),/cursor write failed/); assert.deepEqual(broadcasts,[f.source.sourceProjectId]); assert.deepEqual(f.keys(),["old"]);
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM shared_asset_projection_cursors").get()!.n,0);
    assert.equal(f.db.db.prepare("SELECT attempts FROM shared_asset_projection_jobs").get()!.attempts,1);
    f.db.db.exec("DROP TRIGGER fail_ack; UPDATE shared_asset_projection_jobs SET due=0");
    assert.equal(drainSharedProjections(f.db).commits.filter(c=>c.projectId==="a").length,1);assert.deepEqual(f.keys(),["new"]);assert.equal(f.count(),0);
});

test("expired earlier claimant cannot commit after a new worker claims and projects; newer event supersedes older work", t=>{
    const f=fixture(t);f.hold();
    f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("middle"));
    f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("last"));
    f.release();
    const ids=f.db.db.prepare("SELECT id FROM shared_asset_projection_outbox WHERE asset_id='role' ORDER BY source_revision").all().map(x=>Number(x.id));
    assert.equal(ids.length,2);
    const now=Date.now(), first=claimSharedProjection(f.db.db,now,[ids[0]])!;
    const peer=new BackendDatabase(f.file);try{
        assert.equal(claimSharedProjection(peer.db,now,[ids[0]]),undefined);
        assert.ok(claimSharedProjection(peer.db,now+30_001,[ids[0]]));
        assert.deepEqual(runSharedProjectionClaim(f.db,first,()=>now+30_002).commits,[]);
        assert.equal(drainSharedProjections(peer,[ids[1]],16,()=>now+30_002).commits.filter(c=>c.projectId==="a").length,1);
        assert.deepEqual(f.keys(),["last"]);
        const rev=f.db.getCanvasProjectRevision("a");
        drainSharedProjections(f.db,undefined,16,()=>now+60_003);
        assert.equal(f.db.getCanvasProjectRevision("a"),rev);assert.deepEqual(f.keys(),["last"]);assert.equal(f.count(),0);
    } finally{peer.close();}
});

test("unlinked, archived and rebound consumers are never reinstated during recovery", t=>{
    const f=fixture(t,["a","b","c","d"]); f.hold();
    f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("change")); f.release();
    drainSharedProjections(f.db,undefined,1); // expand subscribers; modifying links now races a previously scheduled target.
    f.db.applyCanvasProjectOperations("a",undefined,[{type:"delete_node",id:"ref"}]);
    f.db.db.prepare("INSERT INTO episode_productions(episode_id,draft_json,published_json,archived_at,updated_at) VALUES('ep-b','{}','{}','frozen','now')").run();
    const other=f.db.upsertAsset({...f.db.getAsset("role")!,id:"other",metadata:{},data:{images:[{url:"/media/private",storageKey:"private"}]}});
    f.db.applyCanvasProjectOperations("c",undefined,[{type:"delete_node",id:"ref"},{type:"add_node",id:"ref",nodeType:"character",metadata:{sharedAssetReference:sourceOf(other)}}]);
    f.db.db.prepare("INSERT INTO tasks(id,project_id,node_id,kind,status,input_json,params_json,created_at,updated_at) VALUES('in-flight','d','generator','canvas-image','running',?,?,?,?)").run('{"reference":"old"}','{}','now','now');
    const frozen=f.db.db.prepare("SELECT * FROM tasks WHERE id='in-flight'").get();
    const before=["a","b","c"].map(id=>f.db.getCanvasProjectRevision(id));
    const commits=drainSharedProjections(f.db);assert.equal(commits.error,undefined); assert.equal(f.count(),0);
    assert.deepEqual(["a","b","c"].map(id=>f.db.getCanvasProjectRevision(id)),before);
    assert.deepEqual(f.keys("d"),["change"]);assert.equal(f.db.db.prepare("SELECT published_json FROM episode_productions WHERE episode_id='ep-b'").get()!.published_json,"{}");
    assert.deepEqual(commits.commits.map(c=>c.projectId),["d"]);assert.deepEqual(f.db.db.prepare("SELECT * FROM tasks WHERE id='in-flight'").get(),frozen);
});

test("hard process exit after source COMMIT and before broadcast: reopened SQLite and worker recover exactly once", async t => {
    const f = fixture(t);
    const child = fork(fileURLToPath(new URL("../../test-fixtures/shared-projection-crash-child.ts",import.meta.url)),
        [f.file, f.source.sourceProjectId, f.source.sourceNodeId], {execArgv:["--import","tsx"],silent:true});
    const exited = once(child,"exit"), ready = once(child,"message");
    try {
        const [message] = await Promise.race([ready, exited.then(([code])=>{throw new Error("worker exited before source COMMIT: "+code);})]);
        assert.equal(message,"after-commit");
        child.kill("SIGKILL");
        await exited;
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
    f.reopen();
    assert.ok(f.db.db.prepare("SELECT 1 FROM canvas_command_receipts WHERE operation_id='hard-exit-source'").get());
    assert.ok(f.count()>0); assert.deepEqual(f.keys(),["old"]);
    // The child was stopped by the parent at the first post-commit publication. No new source edit.
    f.release();
    const stop = startSharedProjectionWorker(f.db,()=>{});
    try { for (let n=0;n<100 && f.count();n++) await time(20); } finally { stop(); }
    assert.equal(f.count(),0); assert.deepEqual(f.keys(),["hard-exit-new"]);
});


test("compressed draft-only consumers and registered node/asset aliases recover without mutating frozen or wrong identities", t => {
    const f=fixture(t,["a","b","c","d"]);
    const sql=f.db.db, source=f.source;
    const saveAlias = (kind:string,id:string,projectId:string) => sql.prepare(`INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence)
        VALUES('drama','character',?,?,?,'role','fixture')`).run(kind,projectId,id);
    saveAlias("asset","legacy-role","");
    saveAlias("node","legacy-node",source.sourceProjectId);
    const rewriteRef = (projectId:string, sharedAssetReference:unknown) => {
        const raw=JSON.parse(String(sql.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id='ref'").get(projectId)!.node_json));
        sql.prepare("UPDATE canvas_nodes SET node_json=? WHERE project_id=? AND node_id='ref'").run(JSON.stringify({...raw,metadata:{...raw.metadata,sharedAssetReference}}),projectId);
    };
    const legacy={...source,assetId:"legacy-role",sourceNodeId:"legacy-node"};
    const other=f.db.upsertAsset({...f.db.getAsset("role")!,id:"other",metadata:{}});
    const conflict={...legacy,assetId:other.id};
    rewriteRef("a",legacy);rewriteRef("b",conflict);
    const draft=(sharedSource:unknown)=>({director:{source:{asset_plan:[{id:"asset",kind:"character",entity_id:"C",version:"old",sharedSource}],
        character_registry:[{id:"C",name:"old"}],subject_registry:[]},assets:{},artifacts:[],sourceHash:"old",workflow:{}}});
    const insert=sql.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,archived_at,updated_at) VALUES(?,1,?,?,1,?,'now')");
    // One owner has no linked canvas node yet: INDEX must enumerate its compressed draft by alias node.
    f.db.applyCanvasProjectOperations("c",undefined,[{type:"delete_node",id:"ref"}]);
    const frozen=compressStoredJsonText(JSON.stringify(draft(legacy)));
    insert.run("ep-c",frozen,frozen,null);
    insert.run("ep-d",frozen,frozen,"archived");
    const wrong=compressStoredJsonText(JSON.stringify(draft(conflict)));
    insert.run("ep-b",wrong,wrong,null);
    const before=sql.prepare("SELECT revision,draft_json,published_json,archived_at FROM episode_productions WHERE episode_id=?");
    const wrongBefore=before.get("ep-b"), frozenBefore=before.get("ep-d");
    f.reopen();
    f.hold();
    f.db.applyCanvasProjectOperations(source.sourceProjectId,undefined,f.edit("new"));
    f.release();f.reopen();
    const result=drainSharedProjections(f.db);
    assert.equal(result.error,undefined);assert.equal(f.count(),0);
    assert.deepEqual(f.keys("a"),["new"],"registered node and directory aliases are live");
    assert.deepEqual(f.keys("b"),["old"],"wrong asset ID does not receive canonical data");
    assert.deepEqual(f.keys("d"),["old"],"archived targets are not reactivated");
    const q=f.db.db.prepare("SELECT revision,draft_json,published_json,archived_at FROM episode_productions WHERE episode_id=?");
    assert.deepEqual(q.get("ep-b"),wrongBefore);assert.deepEqual(q.get("ep-d"),frozenBefore);
    const actual=q.get("ep-c")!;
    const updated=decodeStoredJson<any>(actual.draft_json);
    assert.match(updated.director.source.asset_plan[0].version,/^shared:/);
    assert.deepEqual(updated.director.source.asset_plan[0].sharedSource,legacy,"background sync must not migrate identities");
    assert.deepEqual(actual.published_json,new Uint8Array(frozen),"published snapshot byte exact");
    assert.equal(actual.revision,2);
});

test("one corrupt same-drama draft does not starve a different owner's valid projection",t=>{
    const f=fixture(t,["a","b"]);
    f.db.db.prepare("INSERT INTO episode_productions(episode_id,draft_json,updated_at) VALUES('ep-b',?,'now')").run(new Uint8Array([3,2,1]));
    f.hold();f.db.applyCanvasProjectOperations(f.source.sourceProjectId,undefined,f.edit("new"));f.release();
    drainSharedProjections(f.db);
    assert.deepEqual(f.keys("a"),["new"]);assert.deepEqual(f.keys("b"),["old"]);
    assert.equal(f.db.db.prepare("SELECT attempts FROM shared_asset_projection_jobs WHERE target=?").get(JSON.stringify(["b","ep-b"]))?.attempts,1);
});


test("durable gallery update never rewrites a formal selected_result or its linked H3 outfit", t => {
    const f=fixture(t);
    const sql=f.db.db, source=f.source;
    const locked={id:"locked-image",assetId:"asset",sourceNode:{projectId:"a",nodeId:"ref"},
        selection:{mode:"selected_result",resultId:"old"},provides:["identity"],defaultFor:["identity"]};
    const draft={director:{source:{asset_plan:[{id:"asset",kind:"character",entity_id:"C",sharedSource:source,version:"old"}],
        character_registry:[{id:"C",name:"old"}],subject_registry:[{id:"SUB",entityRef:{ownerKind:"episode",ownerId:"ep-a",kind:"character",id:"C"},pictureBindings:[locked]}]},
        assets:{asset:{storageKey:"old",status:"generated",nodeId:"ref"}},artifacts:[],sourceHash:"old",workflow:{}}};
    sql.prepare("INSERT INTO episode_productions(episode_id,draft_json,updated_at) VALUES('ep-a',?,'now')").run(JSON.stringify(draft));
    f.db.applyCanvasProjectOperations("a",undefined,[{type:"add_node",id:"h3",nodeType:"minimax-h3:video",metadata:{segments:[{
        id:"clip",duration:5,taskMode:"ref2va",prompt:"hold",resultStorageKey:"video:old",
        referenceBindings:[{id:"r",pictureBindingId:"locked-image",groupId:"g",outfitId:"outfit",sourceNodeId:"ref",role:"character_identity",mediaType:"image",storageKey:"old",url:"/media/old"}],
        h3CharacterGroups:{g:{id:"g",characterName:"old",characterNodeId:"ref",characterAssetId:"role",subjectId:"SUB",outfitEnabled:true,voiceEnabled:false,outfits:[
            {id:"outfit",pictureBindingId:"locked-image",name:"old",url:"/media/old",storageKey:"old",enabled:true},
        ]}},
    }]}}],{runtimeWrite:true});
    const old=f.db.getCanvasProject("a")!.nodes as any[], oldClip=old.find(n=>n.id==="h3").metadata.segments[0];
    f.hold(); f.db.applyCanvasProjectOperations(source.sourceProjectId,undefined,f.edit("replacement"));f.release();f.reopen();
    assert.equal(drainSharedProjections(f.db).error,undefined);
    const next=decodeStoredJson<any>(f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep-a'").get()!.draft_json);
    assert.deepEqual(next.director.source.subject_registry[0].pictureBindings,[locked]);
    assert.equal(next.director.assets.asset.storageKey,"old");
    const clip=(f.db.getCanvasProject("a")!.nodes as any[]).find(n=>n.id==="h3").metadata.segments[0];
    assert.deepEqual(clip.referenceBindings,oldClip.referenceBindings);
    assert.deepEqual(clip.h3CharacterGroups.g.outfits.find((x:any)=>x.id==="outfit"),oldClip.h3CharacterGroups.g.outfits[0]);
    assert.equal(clip.resultStorageKey,"video:old");
    assert.deepEqual(f.keys(),["replacement"],"ordinary generator reference is still live");
});

test("verified historical node alias edits the canonical source and never its former node; contradictory IDs reject",t=>{
    const f=fixture(t,["a","b"]), db=f.db, source=f.source;
    db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','node',?,?,?,'fixture')").run(source.sourceProjectId,"old-node",source.assetId);
    db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','asset','','old-asset',?,'fixture')").run(source.assetId);
    const old={...source,assetId:"old-asset",sourceNodeId:"old-node",writeThrough:true};
    const setRef=(id:string,ref:unknown)=>{
        const r=db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id='ref'").get(id)!;
        const n=JSON.parse(String(r.node_json));n.metadata.sharedAssetReference=ref;
        db.db.prepare("UPDATE canvas_nodes SET node_json=? WHERE project_id=? AND node_id='ref'").run(JSON.stringify(n),id);
    };
    setRef("a",old);
    db.applyCanvasProjectOperations("a",undefined,[{type:"update_node",id:"ref",metadata:{characterDescription:"edited alias"}}]);
    assert.equal(db.getAsset("role")!.data.description,"edited alias");
    assert.equal((db.getCanvasProject("a")!.nodes as any[]).find(n=>n.id==="ref").metadata.characterDescription,"edited alias");
    setRef("b",{...old,assetId:"other-unknown"});
    assert.throws(()=>db.applyCanvasProjectOperations("b",undefined,[{type:"update_node",id:"ref",metadata:{characterDescription:"wrong edit"}}]),/身份不一致/);
    assert.equal(db.getAsset("role")!.data.description,"edited alias");
});

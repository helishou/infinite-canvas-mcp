import {test} from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {CURRENT_DATABASE_SCHEMA} from "../database-schema.js";
import {SHARED_IDENTITY_DDL} from "../drama/shared-identity-schema.js";
import {compressStoredJsonText} from "../json-storage.js";
import {digest,fileHash} from "./shared-identity-plan.js";
import {businessHash,executeCopy,prepareCopy,readPlan} from "./shared-identity-rehearsal.js";
const b64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/0AAAAASUVORK5CYII=";
function fixture(t:any) {
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"identity-rehearsal-"));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    const source=path.join(tmp,"original.sqlite"),dir=path.join(tmp,"copy"),md=path.join(tmp,"media");fs.mkdirSync(md);
    const raw=Buffer.from(b64,"base64"),media=path.join(md,"one.png");fs.writeFileSync(media,raw);
    const db=new DatabaseSync(source);db.exec(CURRENT_DATABASE_SCHEMA);db.exec(SHARED_IDENTITY_DDL);db.exec("PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0");
    db.prepare("INSERT INTO schema_migrations VALUES(55,'now')").run();
    const addD=(id:string,p:string)=>{
        db.prepare("INSERT INTO canvas_projects(id,data_json,updated_at) VALUES(?,?,'now')").run(p,JSON.stringify({id:p}));
        db.prepare("INSERT INTO canvas_folders(id,name,created_at) VALUES(?,?,'now')").run(id,id);
        db.prepare("INSERT INTO drama_projects(folder_id,updated_at,shared_asset_canvas_id) VALUES(?,'now',?)").run(id,p);
    };addD("drama","p");addD("other","q");
    const sha=createHash("sha256").update(raw).digest("hex");
    db.prepare("INSERT INTO media_files(storage_key,file_path,mime_type,file_size,width,height,created_at,sha256) VALUES('img',?,'image/png',?,1,1,'now',?)").run(media,raw.length,sha);
    let order=0;
    const node=(id:string,metadata:any={},project="p")=>db.prepare("INSERT INTO canvas_nodes VALUES(?,?,?,?)").run(project,id,order++,JSON.stringify({id,type:"character",title:"同名",metadata:{characterName:"同名",characterDescription:"角色设定",characterImages:[{storageKey:"img",mimeType:"image/png"}],...metadata}}));
    const src=(node:string,asset:string,drama="drama",project="p")=>({dramaId:drama,sourceProjectId:project,sourceNodeId:node,assetId:asset});
    const asset=(id:string,n:string,metadata?:any,owner="drama")=> db.prepare("INSERT INTO assets(id,kind,title,drama_id,metadata_json,created_at,updated_at) VALUES(?,'character','同名',?,?,'now','now')").run(id,owner,JSON.stringify({sharedAssetSource:src(n,id,owner,owner==="drama"?"p":"q"),...metadata}));
    node("authority",{sharedLibraryAssetId:"official"});asset("official","authority");asset("old-alias","authority");
    const binding=(id:string)=>({ownerKind:"canvas",ownerId:"p",kind:"character",entityId:id});
    node("another-node",{productionEntity:binding("E")});asset("historical-b","another-node");
    node("conflict",{productionEntity:binding("F"),characterDescription:"other description"});asset("conflict-dir","conflict");
    asset("orphan","absent");
    node("look",{sharedLibraryAssetId:"costume",characterLookOf:"E"});asset("costume","look");
    node("same-name",{sharedLibraryAssetId:"independent"});asset("independent","same-name");
    node("authority",{sharedLibraryAssetId:"foreign"},"q");asset("foreign","authority",{},"other");
    const shot={id:"shot-11",media:{storageKey:"img",sha256:sha},keep:"unchanged"};
    const published={director:{source:{asset_plan:[{sharedSource:src("another-node","historical-b")}]},shots:[shot]}};
    const draft={director:{assets:{candidate:{nodeId:"another-node"},conflict:{nodeId:"conflict"}},
        source:{asset_plan:[{id:"candidate",kind:"character",entity_id:"E",sharedSource:src("authority","official")},{id:"conflict",kind:"character",entity_id:"F",sharedSource:src("authority","official")}],
        subject_registry:[{id:"subject",pictureBindings:[{id:"binding",sourceNode:{projectId:"p",nodeId:"another-node"},assetId:"historical-b",provides:["identity"]}]}]}}};
    db.prepare("INSERT INTO canvas_productions(project_id,revision,draft_json,published_json,updated_at) VALUES('p',7,?,?,'now')").run(compressStoredJsonText(JSON.stringify(draft)),compressStoredJsonText(JSON.stringify(published)));
    db.prepare("INSERT INTO canvas_production_versions VALUES('p',1,'full',?,'{}','now')").run(JSON.stringify(published));
    db.prepare("INSERT INTO canvas_production_operations VALUES('frozen-receipt','p','req',?,'now')").run(JSON.stringify({history:src("another-node","historical-b"),receipt:"frozen"}));
    db.prepare("INSERT INTO tasks(id,kind,status,input_json,params_json,created_at,updated_at,project_id) VALUES('running','video','running',?,'{}','now','now','p')").run(JSON.stringify({reference:src("another-node","historical-b")}));
    db.prepare("INSERT INTO production_clip_source_dependencies VALUES('canvas','p','seg1','p','another-node','pic','historical-b','subject','identity')").run();
    t.after(()=>{try {db.close();}catch{}});
    return {tmp,dir,md,source,db,media,src};
}
const scope="drama:drama";
const get=(d:DatabaseSync,t:string)=> d.prepare("SELECT * FROM "+t+" ORDER BY rowid").all();
test("audit/plan read-only: formal proof A–E, compressed source evidence, exact live vs frozen traces",t=>{
    const f=fixture(t),before=businessHash(f.db),p=readPlan(f.source,scope,f.md),p2=readPlan(f.source,scope,f.md);
    assert.deepEqual(p,p2);assert.equal(businessHash(f.db),before);
    const group=(id:string)=>p.plan.groups.find(g=>g.nodeId===id)!;
    assert.equal(group("authority").level,"A");assert.deepEqual(p.plan.actions.map(o=>o.assetId),["official","old-alias"]);
    const b=group("another-node");assert.equal(b.level,"B");assert.ok(b.pending);assert.ok(b.suggestions?.some(r=>r.ref.field==="draft_json" && r.ref.path.endsWith("/sourceNode/nodeId")&& r.to==="authority"));
    assert.ok(b.references.some(r=>r.field==="published_json"&&r.status==="frozen"));assert.ok(b.references.some(r=>r.table==="tasks"&&r.status==="frozen"));
    assert.ok(b.references.some(r=>r.table==="canvas_production_versions"&&r.status==="frozen"));assert.ok(b.references.some(r=>r.table==="canvas_production_operations"&&r.status==="frozen"));
    assert.equal(group("conflict").level,"C");assert.equal(group("absent").level,"D");assert.equal(group("look").level,"E");assert.equal(group("same-name").level,"E");
    assert.ok(!p.plan.actions.some(a=>["foreign","costume","historical-b","independent"].includes(a.assetId)));
    assert.ok(group("authority").media.every(m=>m.verified));
    assert.equal(readPlan(f.source,scope).plan.actions.length,0);
});
test("inconsistent owner/receipt, unsupported schemas, missing or tampered bytes are not merged",t=>{
    const f=fixture(t);f.db.prepare("UPDATE assets SET drama_id='other' WHERE id='old-alias'").run();
    assert.equal(readPlan(f.source,scope,f.md).plan.groups.find(g=>g.nodeId==="authority")?.level,"C");
    f.db.prepare("UPDATE assets SET drama_id='drama' WHERE id='old-alias'").run();
    f.db.prepare("INSERT INTO shared_library_receipts VALUES('competing','h',?)").run(JSON.stringify({assetId:"old-alias",source:f.src("authority","old-alias")}));
    assert.equal(readPlan(f.source,scope,f.md).plan.groups.find(g=>g.nodeId==="authority")?.level,"C");
    f.db.prepare("DELETE FROM shared_library_receipts").run();fs.appendFileSync(f.media,"x");
    assert.equal(readPlan(f.source,scope,f.md).plan.groups.find(g=>g.nodeId==="authority")?.level,"D");
    f.db.prepare("INSERT INTO schema_migrations VALUES(100,'later')").run();assert.throws(()=>readPlan(f.source,scope,f.md),/schema/);
});
function entry(f:any,...args:string[]) {
    const script=fileURLToPath(new URL("./shared-identity-rehearsal.ts",import.meta.url));
    const proc=spawnSync(process.execPath,["--import","tsx",script,...args],{encoding:"utf8",cwd:path.join(path.dirname(script),"../..")});return {code:proc.status,out:proc.stdout,err:proc.stderr};
}
test("actual CLI round trip: WAL snapshot, verified backup, re-open/replay, targeted inverse; source, frozen history & PNG unchanged",t=>{
    const f=fixture(t),before=businessHash(f.db),mediaBefore=fileHash(f.media),planOut=path.join(f.tmp,"plan.json");
    const sourceHashes=[fileHash(f.source),fileHash(f.source+"-wal")];
    const audit=entry(f,"plan","--db",f.source,"--scope",scope,"--media-root",f.md,"--output",planOut);assert.equal(audit.code,0,audit.err);
    const p=entry(f,"prepare","--db",f.source,"--scope",scope,"--workspace",f.dir,"--media-root",f.md);assert.equal(p.code,0,p.err);
    const result=JSON.parse(p.out);const params=["--workspace",f.dir,"--scope",scope,"--plan",planOut,"--expect-hash",result.planHash,"--backup",result.backupHash];
    const a=entry(f,"apply",...params);assert.equal(a.code,0,a.err);assert.equal(JSON.parse(a.out).status,"applied-to-copy");
    const w=new DatabaseSync(path.join(f.dir,"rehearsal.sqlite"));const frozen=["canvas_nodes","assets","canvas_productions","canvas_production_versions","canvas_production_operations","tasks","media_files"];
    for(const table of frozen)assert.deepEqual(get(w,table),get(f.db,table),table);
    assert.deepEqual(get(w,"shared_asset_aliases").map(row=>[row.alias_id,row.canonical_asset_id]),[["old-alias","official"]]);w.close();
    assert.equal(JSON.parse(entry(f,"apply",...params).out).status,"already-applied");
    assert.equal(JSON.parse(entry(f,"rollback",...params).out).status,"undone");
    assert.equal(JSON.parse(entry(f,"rollback",...params).out).status,"already-undone");
    assert.equal(entry(f,"apply",...params,"--db",f.source).code,1);
    const restored=new DatabaseSync(path.join(f.dir,"rehearsal.sqlite"),{readOnly:true});assert.equal(businessHash(restored),before);restored.close();
    assert.equal(businessHash(f.db),before);assert.equal(fileHash(f.media),mediaBefore);
    assert.deepEqual([fileHash(f.source),fileHash(f.source+"-wal")],sourceHashes,"source database and uncheckpointed WAL remain byte-identical");
    const backup=roBackup(f);assert.equal(businessHash(backup),before);backup.close();
});
function roBackup(f:any){const manifest=JSON.parse(fs.readFileSync(path.join(f.dir,"manifest.json"),"utf8"));return new DatabaseSync(path.join(f.dir,manifest.backup),{readOnly:true});}
function copy(t:any){
    const f=fixture(t);const p=prepareCopy(f.source,f.dir,scope,f.md);const plan=readPlan(f.source,scope,f.md);
    const work=new DatabaseSync(path.join(f.dir,"rehearsal.sqlite"));t.after(()=>work.close());
    return {...f,p,plan,work,run:(action:"apply"|"rollback")=>executeCopy(action,f.dir,scope,plan,p.planHash,p.backupHash)};
}
test("wrong backup/hash/scope and re-hashed tampered plan cannot write; corrupted backup refuses",t=>{
    const f=copy(t),before=businessHash(f.work),{plan,p}=f;
    assert.throws(()=>executeCopy("apply",f.dir,scope,plan,p.planHash,"b".repeat(64)),/backup/i);
    assert.throws(()=>executeCopy("apply",f.dir,"drama:other",plan,p.planHash,p.backupHash),/scope/i);
    assert.throws(()=>executeCopy("apply",f.dir,scope,plan,"x",p.backupHash),/checksum/i);
    const fake=structuredClone(plan);fake.plan.actions[0].assetId="bogus";fake.hash=digest(fake.plan);
    assert.throws(()=>executeCopy("apply",f.dir,scope,fake,fake.hash,p.backupHash),/backup/i);
    const m=JSON.parse(fs.readFileSync(path.join(f.dir,"manifest.json"),"utf8"));fs.appendFileSync(path.join(f.dir,m.backup),"bad");
    assert.throws(()=>f.run("apply"),/backup/i);assert.equal(businessHash(f.work),before);
});
test("node change with unchanged revision refuses stale plan",t=>{
    const f=copy(t);f.work.prepare("UPDATE canvas_nodes SET node_json=json_set(node_json,'$.title','edited') WHERE project_id='p' AND node_id='authority'").run();
    assert.throws(()=>f.run("apply"),/Stale plan/);assert.equal(get(f.work,"shared_asset_aliases").length,0);
});
test("changed authoritative entity link refuses stale plan; later receipt blocks rollback",t=>{
    const f=copy(t);f.work.prepare("INSERT INTO shared_asset_identities(source_drama_id,kind,canonical_asset_id,source_project_id,source_node_id,evidence) VALUES('drama','character','independent','p','same-name','registered')").run();
    const p=readPlan(path.join(f.dir,"rehearsal.sqlite"),scope,f.md);
    f.work.prepare("INSERT INTO shared_asset_entity_links VALUES('drama','character','canvas','p','entity','primary','','independent','formal')").run();
    assert.notEqual(p.hash,readPlan(path.join(f.dir,"rehearsal.sqlite"),scope,f.md).hash);assert.throws(()=>f.run("apply"),/Stale plan/);
    f.work.exec("DELETE FROM shared_asset_entity_links;DELETE FROM shared_asset_identities");f.run("apply");
    f.work.prepare("UPDATE tasks SET status='completed' WHERE id='running'").run();assert.throws(()=>f.run("rollback"),/subsequent changes/);
    assert.equal(f.work.prepare("SELECT status FROM tasks WHERE id='running'").get()?.status,"completed");
});
test("rollback entire batch when alias insert fails after registering canonical",t=>{
    const f=copy(t);
    f.work.exec("CREATE TRIGGER inject_fault BEFORE INSERT ON shared_asset_aliases BEGIN SELECT RAISE(ABORT,'test fault'); END;");
    assert.throws(()=>f.run("apply"),/test fault/);
    assert.equal(get(f.work,"shared_asset_identities").length,0);assert.equal(get(f.work,"identity_rehearsal_batches").length,0);
});
test("P1 exact resolver uses the applied A redirect after a fresh SQLite open; old frozen storage still points to its original address",async t=>{
    const f=copy(t);
    const {resolveExactSharedIdentity}=await import("../drama/shared-identity.js");
    // Read-only adapter of the backend catalog API: both accessors query real rows.
    // Avoid opening BackendDatabase on the unmodified rehearsal file: its constructor
    // performs independent schema maintenance and would obscure the write-isolation check.
    const ctx=(raw:DatabaseSync)=>{
        const decode=(a:Record<string,unknown>)=>({id:a.id,kind:a.kind,dramaId:a.drama_id,metadata:JSON.parse(String(a.metadata_json))});
        return {db:raw,
            listSharedAssetRecordsForProject:(project:string)=>raw.prepare("SELECT * FROM assets WHERE json_extract(metadata_json,'$.sharedAssetSource.sourceProjectId')=?").all(project).map(decode),
            getAssetRecord:(id:string)=>{const row=raw.prepare("SELECT * FROM assets WHERE id=?").get(id);return row?decode(row):null;}
        } as any;
    };
    const input={consumerOwner:{kind:"canvas",id:"p"} as const,kind:"character" as const,...f.src("authority","old-alias")};
    const before=businessHash(f.work);
    const legacy=resolveExactSharedIdentity(ctx(f.work),input);
    assert.equal(legacy.status,"resolved");
    if(legacy.status!=="resolved")throw Error("legacy source should remain readable");
    assert.deepEqual(legacy.canonical,f.src("authority","official"));
    assert.equal(legacy.identityRevision,0);
    assert.equal(get(f.work,"shared_asset_identities").length,0);
    assert.equal(get(f.work,"shared_asset_aliases").length,0);
    assert.equal(businessHash(f.work),before,"legacy exact lookup must not register during a read");
    f.run("apply");
    const reopened=new DatabaseSync(path.join(f.dir,"rehearsal.sqlite"),{readOnly:true});
    try {
        const got=resolveExactSharedIdentity(ctx(reopened),input);
        assert.equal(got.status,"resolved");if(got.status!=="resolved")return;
        assert.equal(got.matchedBy,"verified-alias");assert.deepEqual(got.canonical,f.src("authority","official"));
        assert.equal(got.identityRevision,1);assert.equal(got.sourceRevision,1);
        assert.deepEqual(get(reopened,"shared_asset_aliases").map(r=>[r.alias_id,r.canonical_asset_id]),[["old-alias","official"]]);
        const exactCanonical=resolveExactSharedIdentity(ctx(reopened),{...input,assetId:"official"});
        assert.equal(exactCanonical.status,"resolved");if(exactCanonical.status==="resolved")assert.deepEqual(exactCanonical.canonical,got.canonical);
        assert.equal(resolveExactSharedIdentity(ctx(reopened),{...input,assetId:"nonexistent"}).status,"conflict");
        assert.equal(resolveExactSharedIdentity(ctx(reopened),{...input,sourceNodeId:"same-name"}).status,"conflict");
        assert.equal(resolveExactSharedIdentity(ctx(reopened),{...input,consumerOwner:{kind:"canvas",id:"q"}}).status,"forbidden");
        assert.deepEqual(get(reopened,"canvas_production_versions"),get(f.db,"canvas_production_versions"));
    }finally{reopened.close();}
});
test("namespace collisions never generate a live automatic rewrite suggestion; independent directory payload prevents A",t=>{
    const f=fixture(t);
    f.db.prepare("INSERT INTO canvas_productions(project_id,revision,draft_json,updated_at) VALUES('q',1,?,'now')").run(JSON.stringify({director:{source:{subject_registry:[{id:"foreignSubject",pictureBindings:[{assetId:"historical-b",sourceNode:{projectId:"q",nodeId:"another-node"}}]}]}}}));
    const g=readPlan(f.source,scope,f.md).plan.groups.find(g=>g.nodeId==="another-node")!;
    assert.ok(g.references.some(r=>r.table==="canvas_productions"&&r.row==="q"&&r.needsContext));
    assert.ok(!g.suggestions?.some(s=>s.ref.table==="canvas_productions"&&s.ref.row==="q"));
    f.db.prepare("UPDATE assets SET data_json=? WHERE id='old-alias'").run(JSON.stringify({description:"independent draft"}));
    const report=readPlan(f.source,scope,f.md);
    assert.equal(report.plan.groups.find(g=>g.nodeId==="authority")?.level,"C");assert.equal(report.plan.actions.length,0);
});
test("schema 54 may be audited but prepare will not upgrade the source",t=>{
    const f=fixture(t);f.db.exec("UPDATE schema_migrations SET version=54");
    assert.equal(readPlan(f.source,scope,f.md).plan.schema,54);assert.throws(()=>prepareCopy(f.source,f.dir,scope,f.md),/schema 55/);
    assert.equal(f.db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v,54);
});

test("legacy self-pointer is B only with exact formal proof; real registration and conflicting media are not merged",t=>{
    const f=fixture(t);
    f.db.prepare("UPDATE canvas_nodes SET node_json=json_set(node_json,'$.metadata.sharedLibraryAssetId','historical-b') WHERE project_id='p' AND node_id='another-node'").run();
    const candidate=()=>readPlan(f.source,scope,f.md).plan.groups.find(g=>g.nodeId==="another-node")!;
    assert.equal(candidate().level,"B");
    assert.equal(candidate().canonicalId,"official");
    assert.ok(candidate().pending);
    assert.ok(!readPlan(f.source,scope,f.md).plan.actions.some(a=>a.assetId==="historical-b"));
    f.db.prepare("INSERT INTO shared_library_receipts VALUES('independent','h',?)").run(JSON.stringify({assetId:"historical-b",source:f.src("another-node","historical-b")}));
    assert.equal(candidate().level,"C","an actual independent registration receipt must be retained");
    f.db.prepare("DELETE FROM shared_library_receipts").run();
    f.db.prepare("INSERT INTO shared_asset_identities(source_drama_id,kind,canonical_asset_id,source_project_id,source_node_id,evidence) VALUES('drama','character','historical-b','p','another-node','registered')").run();
    assert.equal(candidate().level,"C");
});

test("opt-in B projection mapping is deferred with active work; isolated idle copy creates flat redirects without touching source, history or nodes",async t=>{
    const f=fixture(t);
    f.db.prepare("UPDATE canvas_nodes SET node_json=json_set(node_json,'$.metadata.sharedLibraryAssetId','historical-b') WHERE project_id='p' AND node_id='another-node'").run();
    assert.match(readPlan(f.source,scope,f.md,true).plan.groups.find(g=>g.nodeId==="another-node")!.pending!,/active/);
    f.db.prepare("UPDATE tasks SET status='completed' WHERE id='running'").run();
    const before=businessHash(f.db),plan=readPlan(f.source,scope,f.md,true);
    assert.deepEqual(plan.plan.actions.map(a=>[a.type,a.assetId]),[["canonical","official"],["asset-alias","old-alias"],["asset-alias","historical-b"],["node-alias","another-node"]]);
    const p=prepareCopy(f.source,f.dir,scope,f.md,true);
    assert.equal(p.planHash,plan.hash);
    const run=(action:"apply"|"rollback")=>executeCopy(action,f.dir,scope,plan,p.planHash,p.backupHash);
    assert.equal(run("apply").status,"applied-to-copy");
    const work=new DatabaseSync(path.join(f.dir,"rehearsal.sqlite"));
    try {
        for(const table of ["canvas_nodes","assets","canvas_productions","canvas_production_versions","canvas_production_operations","tasks","media_files","production_clip_source_dependencies"])
            assert.deepEqual(get(work,table),get(f.db,table),table);
        assert.deepEqual(get(work,"shared_asset_aliases").map(r=>[r.alias_type,r.alias_id,r.canonical_asset_id]),[
            ["asset","old-alias","official"],["asset","historical-b","official"],["node","another-node","official"]]);
        const resolver=await import("../drama/shared-identity.js");
        const decode=(a:any)=>({id:a.id,kind:a.kind,dramaId:a.drama_id,metadata:JSON.parse(String(a.metadata_json)),data:{}});
        const {SqliteMediaCatalog}=await import("../stores/sqlite-media-catalog.js");
        const catalog=new SqliteMediaCatalog(work);
        const ctx={db:work,getMediaFile:catalog.getMediaFile.bind(catalog),
            getSetting:(key:string)=>{const row=work.prepare("SELECT value_json FROM runtime_settings WHERE key=?").get(key) as {value_json?:string}|undefined;return row?.value_json?JSON.parse(row.value_json):undefined;},
            listSharedAssetRecordsForProject:(project:string)=>work.prepare("SELECT * FROM assets WHERE json_extract(metadata_json,'$.sharedAssetSource.sourceProjectId')=?").all(project).map(decode),
            getAssetRecord:(id:string)=>{const row=work.prepare("SELECT * FROM assets WHERE id=?").get(id);return row?decode(row):null;}} as any;
        const got=resolver.resolveExactSharedIdentity(ctx,{consumerOwner:{kind:"canvas",id:"p"},kind:"character",...f.src("another-node","historical-b")});
        assert.equal(got.status,"resolved");if(got.status==="resolved")assert.deepEqual(got.canonical,f.src("authority","official"));
        assert.deepEqual(resolver.searchSharedIdentityCandidates(ctx,{consumerOwner:{kind:"canvas",id:"p"},kind:"character",name:"同名"}).filter(c=>c.sourceRole==="canonical").map(c=>c.assetId).sort(),["costume","independent","official"]);
        assert.equal(run("apply").status,"already-applied");
        assert.equal(run("rollback").status,"undone");
        assert.equal(businessHash(work),before);
    } finally {work.close();}
    assert.equal(businessHash(f.db),before);
});

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { CURRENT_DATABASE_SCHEMA } from "../database-schema.js";
import { SHARED_IDENTITY_DDL } from "../drama/shared-identity-schema.js";
import { compressStoredJsonText } from "../json-storage.js";
import { fileHash } from "./shared-identity-plan.js";
import { businessHash } from "./shared-identity-rehearsal.js";

const backend = fileURLToPath(new URL("../..", import.meta.url));
const repair = fileURLToPath(new URL("./repair-dangling-shared-assets.ts", import.meta.url));
const unify = fileURLToPath(new URL("../../../scripts/unify-shared-scene-assets.mjs", import.meta.url));
const run = (f:string, args:string[], env?:NodeJS.ProcessEnv) => spawnSync(process.execPath, [...(f.endsWith(".ts")?["--import","tsx"]:[]),f,...args],{cwd:backend,env:{...process.env,...env},encoding:"utf8"});
function fixture(t:TestContext) {
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"old-assets-audit-")), file=path.join(tmp,"runtime.sqlite");
    const db=new DatabaseSync(file);db.exec(CURRENT_DATABASE_SCHEMA);db.exec(SHARED_IDENTITY_DDL);db.exec("PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;");
    t.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    const addDrama=(id:string,p:string)=>{
        db.prepare("INSERT INTO canvas_projects(id,data_json,updated_at) VALUES(?,?,'now')").run(p,JSON.stringify({id:p}));
        db.prepare("INSERT INTO canvas_folders VALUES(?,?,'now')").run(id,id);
        db.prepare("INSERT INTO drama_projects(folder_id,updated_at,shared_asset_canvas_id) VALUES(?,'now',?)").run(id,p);
    };addDrama("d","p");addDrama("foreign","q");
    const source=(nodeId:string,id:string,project="p",drama="d")=>({dramaId:drama,assetId:id,sourceProjectId:project,sourceNodeId:nodeId});
    const insert=(id:string,meta:unknown,owner="d")=>db.prepare("INSERT INTO assets(id,kind,title,drama_id,metadata_json,created_at,updated_at) VALUES(?,'scene','same',?,?,'now','now')").run(id,owner,JSON.stringify(meta));
    const raw=(n:string,p:string,role="scene",metadata={})=>db.prepare("INSERT INTO canvas_nodes VALUES(?,?,0,?)").run(p,n,JSON.stringify({id:n,type:role,title:"same",metadata}));
    raw("library-s","p");raw("library-s","q");raw("wrong-kind","p","character");raw("separate","p");
    insert("canonical",{sharedAssetSource:source("library-s","canonical"),sharedAssetMissing:true,sharedAssetMissingReason:"source_node_missing"});
    insert("duplicate",{sharedAssetSource:source("library-s","duplicate")});
    insert("other-entity",{sharedAssetSource:source("separate","other-entity")});
    insert("elsewhere",{sharedAssetSource:source("library-s","elsewhere","q","foreign")},"foreign");
    insert("owner-mismatch",{sharedAssetSource:source("library-s","owner-mismatch","q","d")});
    insert("dangling",{sharedAssetSource:source("missing","dangling")});
    insert("dead-project",{sharedAssetSource:source("dead","dead-project","absent")});
    insert("bad-type",{sharedAssetSource:source("wrong-kind","bad-type")});
    insert("missing-address",{sharedAssetSource:{dramaId:"d",assetId:"id"}});
    insert("unrelated",{description:"ordinary media"});
    db.prepare("INSERT INTO assets(id,kind,title,metadata_json,created_at,updated_at) VALUES('bad-json','scene','bad','{','now','now')").run();
    const published={director:{source:{asset_plan:[{sharedSource:source("library-s","duplicate")},{sharedSource:source("missing","dangling")}],subjects:[{id:"duplicate"}]}}};
    db.prepare("INSERT INTO canvas_productions(project_id,revision,draft_json,published_json,updated_at) VALUES('p',8,'{}',?,'now')").run(compressStoredJsonText(JSON.stringify(published)));
    db.prepare("INSERT INTO drama_asset_versions(id,drama_id,asset_id,source_project_id,source_node_id,source_version,storage_key,sha256,snapshot_json,evidence,created_at) VALUES('archived','d','duplicate','p','library-s',1,'image:frozen','frozen-hash','{}','','now')").run();
    db.prepare("INSERT INTO tasks(id,kind,status,input_json,params_json,created_at,updated_at,project_id) VALUES('history','video','success',?,'{}','now','now','p')").run(JSON.stringify({refs:[source("missing","dangling")]}));
    const prior=businessHash(db), hashes=[fileHash(file),fileHash(file+"-wal")];
    const unchanged=()=>{assert.equal(businessHash(db),prior);assert.deepEqual([fileHash(file),fileHash(file+"-wal")],hashes);};
    return {tmp,file,db,unchanged};
}

test("old dangling repair command reports missing and malformed source rows without deleting records or changing missing flags", t=>{
    const f=fixture(t);
    const p=run(repair,["--db",f.file]);assert.equal(p.status,0,p.stderr);
    const report=JSON.parse(p.stdout);
    assert.equal(report.dryRun,true);assert.equal(report.applied,false);assert.equal(report.summary.purged,0);
    assert.equal(report.summary.dangling,2);
    const one=(id:string)=>report.entries.find((x:any)=>x.id===id);
    assert.equal(one("canonical").status,"stale_missing_flag");
    assert.equal(one("dangling").reason,"source_node_missing");
    assert.equal(one("dead-project").reason,"source_project_missing");
    assert.equal(one("owner-mismatch").reason,"source_owner_conflict");
    assert.equal(one("bad-json").reason,"asset_metadata_unrecognized");
    assert.equal(one("missing-address").reason,"source_address_incomplete");
    assert.equal(one("duplicate").status,"valid");assert.equal(one("unrelated"),undefined);
    for(const args of [["--apply"],["--purge"],["--apply","--purge"],["--purge","--unknown"]]) {
        const fail=run(repair,["--db",f.file,...args]);assert.notEqual(fail.status,0);assert.match(fail.stderr,/retired|Unknown/);
    }
    f.unchanged();
});
test("old scene unifier without flags emits only same-owner duplicate candidates, and rejects mutation flags", t=>{
    const f=fixture(t);
    const p=run(unify,[],{DB_FILE:f.file});assert.equal(p.status,0,p.stderr);
    const report=JSON.parse(p.stdout);
    assert.equal(report.applied,false);assert.equal(report.merged,0);
    assert.equal(report.duplicates.length,1);assert.deepEqual(report.duplicates[0].records.map((r:any)=>r.directoryId),["canonical","duplicate"]);
    assert.equal(report.unresolved.find((r:any)=>r.id==="owner-mismatch").reason,"source_address_unverified");
    assert.equal(report.unresolved.find((r:any)=>r.id==="bad-json").reason,"metadata_unrecognized");
    assert.equal(report.unresolved.find((r:any)=>r.id==="bad-type").reason,"source_node_type_unverified");
    for(const flag of ["--apply","--purge"]) { const fail=run(unify,["--db",f.file,flag]);assert.notEqual(fail.status,0);assert.match(fail.stderr,/read-only/); }
    f.unchanged();assert.ok(!fs.existsSync(path.join(f.tmp,"tmp","backup")));
});
test("legacy commands do not create a missing database or open one with a retired mutation request",t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"old-assets-audit-missing-"));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    const file=path.join(tmp,"does-not-exist.sqlite");
    for(const script of [repair,unify]) {
        assert.notEqual(run(script,["--db",file]).status,0);
        assert.notEqual(run(script,["--db",file,"--apply"]).status,0);
        assert.equal(fs.existsSync(file),false);
    }
});

/**
 * No write command accepts a source database. prepare opens the source read-only;
 * apply/rollback accept an explicitly prepared private directory and verify its copy and backup.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createDatabaseSnapshot } from "../database-snapshots.js";
import { query, digest, fileHash, makePlan, type Plan } from "./shared-identity-plan.js";

const marker="identity_rehearsal_copy", journal="identity_rehearsal_batches";
const quoted=(s:string)=>'"'+s.replaceAll('"','""')+'"';
const ro=(p:string)=>{const db=new DatabaseSync(fs.realpathSync(p),{readOnly:true});db.exec("PRAGMA trusted_schema=OFF");return db;};
function integrity(db:DatabaseSync) {
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check!=="ok"||db.prepare("PRAGMA foreign_key_check").get()) throw Error("Database failed integrity or foreign key checks.");
}
/** Strict offline-only rollback guard. Hash every business row, including frozen jobs and consumers outside scope.
 * No unsupported format is rewritten. A later edit anywhere rejects rollback rather than risking data loss. */
export function businessHash(db: DatabaseSync, excludeRegistry=false, ownedEvidence?:string) {
    const h=createHash("sha256"), exclusions=new Set([marker,journal]);
    // With ownedEvidence ignore only rows created by this exact plan, not the rest of the registry.
    const schema=query(db,"SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
    for(const row of schema) {
        if(exclusions.has(row.tbl_name))continue;
        h.update(digest(row));
        if(row.type!=="table")continue;
        if(/create\s+virtual\s+table/i.test(row.sql))throw Error("Unsupported virtual table for rehearsal: "+row.name);
        const pk=query(db,"PRAGMA table_info("+quoted(row.name)+")").filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>quoted(c.name));
        const knownWrite=excludeRegistry && ["shared_asset_aliases","shared_asset_identities"].includes(row.name);
        if(knownWrite && !ownedEvidence)throw Error("Expected an exact evidence marker.");
        const stmt=db.prepare("SELECT * FROM "+quoted(row.name)+(knownWrite?" WHERE evidence IS NOT ?":"")+" ORDER BY "+(pk.length?pk.join(","):"rowid"));
        stmt.setReadBigInts(true);
        for(const r of stmt.iterate(...(knownWrite?[ownedEvidence!]:[]))) {
            // Preserve column order, blob bytes and 64-bit integer fidelity without global JSON serialization.
            for(const v of Object.values(r)) {
                const t=v===null?"null":v instanceof Uint8Array?"bytes":typeof v;
                const b=v instanceof Uint8Array?v:Buffer.from(v===null?"":String(v));
                h.update(t+":"+b.byteLength+":");h.update(b);
            }
            h.update(";");
        }
    }
    return h.digest("hex");
}
const normalizeScope=(s:string)=>{ if (!s.startsWith("drama:")||!s.slice(6).trim()||s.slice(6).trim()!==s.slice(6)) throw Error("Specify one exact --scope drama:<id>."); return s.slice(6); };
const verifiedRoot=(p:string|undefined)=> p?fs.realpathSync(p):undefined;
function tx<T>(db:DatabaseSync,sql:string,fn:()=>T) {db.exec(sql);try {const result=fn();db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}}
type Envelope={plan:Plan;hash:string};
export function readPlan(source:string,scope:string,mediaRoot?:string,includeProjections=false):Envelope {
    const db=ro(source);try{return tx(db,"BEGIN",()=>{const plan=makePlan(db,normalizeScope(scope),verifiedRoot(mediaRoot),includeProjections);return {plan,hash:digest(plan)};});}finally {db.close();}
}
const jsonFile=(file:string,value:unknown)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
export function prepareCopy(source:string,directory:string,scope:string,mediaRoot?:string,includeProjections=false) {
    const src=fs.realpathSync(source), input=ro(src), root=verifiedRoot(mediaRoot);
    const dir=path.resolve(directory);fs.mkdirSync(dir,{mode:0o700}); // no pre-existing directory, symlinks, or overwrite
    const work=path.join(dir,"rehearsal.sqlite");
    let copy:DatabaseSync|undefined;
    try {
        const actualDir=fs.realpathSync(dir);
        const drama=normalizeScope(scope);
        if(Number(input.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v) < 55 || Number(input.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v) > 56)throw Error("Rehearsal requires schema 55 or 56 on a separate upgraded copy. Source was not upgraded.");
        const backup=createDatabaseSnapshot(input,work,"identity-backup");
        const snap=ro(backup);
        let base:Envelope;
        try { integrity(snap);base=tx(snap,"BEGIN",()=>{const plan=makePlan(snap,drama,root,includeProjections);return {plan,hash:digest(plan)};}); }finally{snap.close();}
        const backupHash=fileHash(backup);fs.copyFileSync(backup,work,fs.constants.COPYFILE_EXCL);fs.chmodSync(work,0o600);
        copy=new DatabaseSync(work); const db=copy;
        const conf={directory:actualDir,scope,source:src,mediaRoot:root??null,includeProjections,backup:path.basename(backup),backupHash};
        tx(db,"BEGIN IMMEDIATE",()=>{
            db.exec("CREATE TABLE "+marker+"(id INTEGER PRIMARY KEY CHECK(id=1),manifest TEXT NOT NULL); CREATE TABLE "+journal+"(hash TEXT PRIMARY KEY, status TEXT NOT NULL, before_hash TEXT NOT NULL, after_hash TEXT NOT NULL, immutable_hash TEXT NOT NULL, inverse_json TEXT NOT NULL)");
            db.prepare("INSERT INTO "+marker+" VALUES(1,?)").run(JSON.stringify(conf));
        });
        jsonFile(path.join(dir,"manifest.json"),conf);
        jsonFile(path.join(dir,"plan.json"),base);
        return {workspace:actualDir,planHash:base.hash,backupHash,scope,actions:base.plan.actions.length};
    }finally{copy?.close();input.close();}
}
function openPrepared(dir:string,scope:string,backupHash:string) {
    const root=fs.realpathSync(dir), work=path.join(root,"rehearsal.sqlite");
    const conf=JSON.parse(fs.readFileSync(path.join(root,"manifest.json"),"utf8"));
    if(conf.directory!==root||conf.scope!==scope||!/^rehearsal\.sqlite\.identity-backup-[a-f\d-]+\.sqlite$/.test(conf.backup))throw Error("Not this rehearsal workspace or scope.");
    if(!/^[a-f\d]{64}$/.test(backupHash)||conf.backupHash!==backupHash)throw Error("Explicit verified backup digest does not match.");
    const backup=path.join(root,conf.backup);
    for(const f of [work,backup]) {
        const s=fs.lstatSync(f);
        if(!s.isFile()||s.nlink!==1||fs.realpathSync(f)!==f||conf.source===f)throw Error("Target must be a new regular rehearsal copy, not its source.");
    }
    if(fileHash(backup)!==backupHash)throw Error("Backup contents do not match its verified digest.");
    const safe=ro(work);try {if(safe.prepare("SELECT manifest FROM "+marker+" WHERE id=1").get()?.manifest!==JSON.stringify(conf))throw Error("Not a prepared rehearsal copy.");}finally{safe.close();}
    const db=new DatabaseSync(work);db.exec("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF");
    return {db,conf,backup};
}
export function executeCopy(action:"apply"|"rollback",dir:string,scope:string,env:Envelope,expectHash:string,backupHash:string) {
    const drama=normalizeScope(scope);
    if(!expectHash || env.hash!==expectHash || digest(env.plan)!==expectHash || env.plan.scope!==scope || env.plan.algorithm!=="shared-source-rehearsal/2")throw Error("Plan checksum, scope or algorithm mismatch.");
    const {db,conf,backup}=openPrepared(dir,scope,backupHash);
    try {
        if (Boolean(conf.includeProjections)!==env.plan.includeProjections) throw Error("Projection rehearsal mode mismatch.");
        const base=readPlan(backup,scope,conf.mediaRoot??undefined,env.plan.includeProjections);
        if(base.hash!==expectHash)throw Error("Plan or verified source media no longer matches backup.");
        return tx(db,"BEGIN IMMEDIATE",()=>{
            const prev=db.prepare("SELECT * FROM "+journal+" WHERE hash=?").get(expectHash);
            const state=businessHash(db);
            if(prev){
                if(prev.status==="applied"&&action==="apply"&&state===prev.after_hash)return {status:"already-applied",hash:expectHash};
                if(prev.status==="undone"&&action==="rollback"&&state===prev.before_hash)return {status:"already-undone",hash:expectHash};
                if(prev.status!=="applied"||action!=="rollback"||state!==prev.after_hash)throw Error("Conflicting replay or subsequent changes. Restore a separate copy; do not overwrite edits.");
                // Derive inverse exclusively from re-verified plan, not arbitrary journal-supplied SQL.
                if(prev.inverse_json!==JSON.stringify([...env.plan.actions].reverse()))throw Error("Journal inverse does not match the verified plan.");
                for(const op of [...env.plan.actions].reverse()) {
                    const count=op.type!=="canonical" ? db.prepare("DELETE FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type=? AND alias_project_id=? AND alias_id=? AND canonical_asset_id=? AND evidence=?").run(drama,op.kind,op.type==="node-alias"?"node":"asset",op.type==="node-alias"?env.plan.project:"",op.assetId,op.canonicalId,"rehearsal:"+expectHash).changes :
                    db.prepare("DELETE FROM shared_asset_identities WHERE source_drama_id=? AND kind=? AND canonical_asset_id=? AND source_project_id=? AND source_node_id=? AND identity_revision=1 AND evidence=?").run(drama,op.kind,op.canonicalId,env.plan.project,op.nodeId,"rehearsal:"+expectHash).changes;
                    if(count!==1)throw Error("Inverse guard failed.");
                }
                integrity(db);if(businessHash(db)!==prev.before_hash) throw Error("Inverse verification failed.");
                db.prepare("UPDATE "+journal+" SET status='undone' WHERE hash=?").run(expectHash);
                return {status:"undone",hash:expectHash};
            }
            if(action==="rollback")throw Error("No applied batch to roll back.");
            const now=makePlan(db,drama,conf.mediaRoot??undefined,env.plan.includeProjections);
            if(digest(now)!==expectHash)throw Error("Stale plan. Re-audit the copy.");
            if(now.issues.length || !now.actions.length)throw Error("There are scan issues or no eligible changes. Nothing applied.");
            const evidence="rehearsal:"+expectHash;
            if(db.prepare("SELECT 1 FROM shared_asset_identities WHERE evidence=? UNION ALL SELECT 1 FROM shared_asset_aliases WHERE evidence=? LIMIT 1").get(evidence,evidence))throw Error("Unexpected evidence collision.");
            const immutable=businessHash(db,true,evidence);
            for(const op of now.actions){
                if(op.type==="canonical")db.prepare("INSERT INTO shared_asset_identities(source_drama_id,kind,canonical_asset_id,source_project_id,source_node_id,evidence) VALUES(?,?,?,?,?,?)").run(drama,op.kind,op.canonicalId,now.project,op.nodeId,"rehearsal:"+expectHash);
                else db.prepare("INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence) VALUES(?,?,?,?,?,?,?)").run(drama,op.kind,op.type==="node-alias"?"node":"asset",op.type==="node-alias"?now.project:"",op.assetId,op.canonicalId,"rehearsal:"+expectHash);
            }
            integrity(db);
            if(businessHash(db,true,evidence)!==immutable)throw Error("Unexpected changes outside allowed identity indexes.");
            const after=businessHash(db);
            db.prepare("INSERT INTO "+journal+" VALUES(?,'applied',?,?,?,?)").run(expectHash,state,after,immutable,JSON.stringify([...now.actions].reverse()));
            return {status:"applied-to-copy",hash:expectHash,actions:now.actions.length};
        });
    }finally{db.close();}
}
export function cli(argv:string[]) {
    const [cmd,...args]=argv;
    const {values:v}=parseArgs({args,strict:true,options:{db:{type:"string"},scope:{type:"string"},"media-root":{type:"string"},"include-projections":{type:"boolean"},workspace:{type:"string"},output:{type:"string"},plan:{type:"string"},"expect-hash":{type:"string"},backup:{type:"string"},format:{type:"string"}}});
    if(v.format && v.format!=="json")throw Error("Supported format is json.");
    const req=(s:string|undefined,name:string)=>{if(!s)throw Error("Missing --"+name);return s;};
    if(cmd==="audit"||cmd==="plan"){
        const f=req(v.db,"db");let scopes=v.scope?[v.scope]:[];
        if(!scopes.length && cmd==="audit"){const db=ro(f);try {scopes=query(db,"SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id IS NOT NULL ORDER BY folder_id").map(r=>"drama:"+r.folder_id);}finally{db.close();}}
        else if(!scopes.length)throw Error("Plan one drama at a time with --scope.");
        const results=scopes.map(s=>readPlan(f,s,v["media-root"],v["include-projections"]));
        const out=cmd==="plan"?results[0]:results;
        if(v.output)jsonFile(v.output,out);return v.output?{output:v.output}:out;
    }
    if(cmd==="prepare")return prepareCopy(req(v.db,"db"),req(v.workspace,"workspace"),req(v.scope,"scope"),v["media-root"],v["include-projections"]);
    if(cmd==="apply"||cmd==="rollback"){
        if(v.db)throw Error("Apply/rollback cannot accept --db. Use a prepared rehearsal workspace.");
        return executeCopy(cmd,req(v.workspace,"workspace"),req(v.scope,"scope"),JSON.parse(fs.readFileSync(req(v.plan,"plan"),"utf8")),req(v["expect-hash"],"expect-hash"),req(v.backup,"backup"));
    }
    throw Error("Use audit, plan, prepare, apply, or rollback. See docs/shared-identity-rehearsal.md.");
}
if(process.argv[1] && fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))try{console.log(JSON.stringify(cli(process.argv.slice(2)),null,2));}catch(e){console.error(e instanceof Error?e.message:String(e));process.exitCode=1;}

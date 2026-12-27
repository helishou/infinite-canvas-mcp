/** Copy-only migration of already-linked episode cards missing their formal source.
 * The backup and prepared plan are immutable. Apply writes a fresh staging DB
 * through ordinary production edits, then exposes it only after validation.
 * No write command receives a source path or replaces any existing database. */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createDatabaseSnapshot } from "../database-snapshots.js";
import { DATABASE_SCHEMA_VERSION } from "../database-upgrade.js";
import { digest, fileHash } from "./shared-identity-plan.js";
import { businessHash } from "./shared-identity-rehearsal.js";
import type { BackendDatabase } from "../db.js";
import type { ExactSource } from "../drama/shared-identity.js";

type Row = Record<string, any>;
type Action = { episodeId:string; revision:number; canvasId:string; assetId:string; entityId:string; nodeId:string; source:ExactSource; identityRevision:number; sourceRevision:number };
type Plan = { version:1; dramaId:string; actions:Action[]; reports:unknown; baseline:string };
type Manifest = { directory:string; dramaId:string; backup:string; backupHash:string; planHash:string; mediaRoot:string|null };
const rows=(v:unknown):Row[]=>Array.isArray(v)?v.filter(x=>x&&typeof x==="object"):[];
const same=(a:unknown,b:unknown)=>digest(a??null)===digest(b??null);
const regular=(file:string)=>{const s=fs.lstatSync(file);if(!s.isFile()||s.nlink!==1||fs.realpathSync(file)!==file)throw Error("Not an isolated regular file: "+path.basename(file));return file;};
const writeJson=(file:string,value:unknown)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
const integrity=(db:DatabaseSync)=>{if(db.prepare("PRAGMA integrity_check").get()?.integrity_check!=="ok"||db.prepare("PRAGMA foreign_key_check").get())throw Error("SQLite integrity or foreign key check failed");};
const readOnly=(file:string)=>new DatabaseSync(file,{readOnly:true});
function verifyMedia(db:BackendDatabase,key:string,mediaRoot:string|null){
    if(!key)return true;
    const media=db.getMediaFile(key);
    if(!media||!mediaRoot||!media.mimeType.startsWith("image/")||!media.sha256||!media.bytes)return false;
    try{
        const file=fs.realpathSync(media.filePath),rel=path.relative(mediaRoot,file);
        return !!rel&&rel!==".."&&!rel.startsWith(".."+path.sep)&&!path.isAbsolute(rel)&&fs.statSync(file).isFile()&&
            fs.statSync(file).size===media.bytes&&fileHash(file)===media.sha256;
    }catch{return false;}
}
async function openCopy(file:string, runtimeDir:string){
    // The application constructor initializes directories; CLI pins them before
    // importing BackendDatabase. Never initialize a user's configured data dir.
    process.env.INFINITE_CANVAS_DATA_DIR=runtimeDir;
    process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(runtimeDir,"media");
    const {BackendDatabase}=await import("../db.js");
    return new BackendDatabase(file);
}
function containsActiveWork(db:BackendDatabase,episodeId:string,canvasId:string,dramaId:string){
    const active="('pending','queued','running','paused','awaiting_review','awaiting_confirmation')";
    const q=(sql:string,...args:string[])=>Boolean(db.db.prepare(sql).get(...args));
    return q("SELECT 1 FROM drama_pipeline_jobs WHERE drama_id=? AND (episode_id=? OR episode_id IS NULL) AND status IN "+active,dramaId,episodeId)||
        q("SELECT 1 FROM episode_production_batches WHERE episode_id=? AND status IN "+active,episodeId)||
        q("SELECT 1 FROM episode_production_runs WHERE episode_id=? AND status IN "+active,episodeId)||
        q("SELECT 1 FROM production_task_bindings b JOIN tasks t ON b.task_id=t.id WHERE ((b.owner_kind='episode' AND b.owner_id=?) OR b.project_id=?) AND t.status IN "+active,episodeId,canvasId)||
        q("SELECT 1 FROM drama_scene_instances s WHERE s.episode_id=? AND (EXISTS(SELECT 1 FROM scene_production_batches b WHERE b.scene_id=s.id AND b.status IN "+active+") OR EXISTS(SELECT 1 FROM scene_production_runs r WHERE r.scene_id=s.id AND r.status IN "+active+"))",episodeId)||
        q("SELECT 1 FROM local_asset_image_intents WHERE episode_id=? AND state='submitting'",episodeId)||
        q("SELECT 1 FROM episode_segment_prompt_states WHERE episode_id=? AND prompt_status IN ('queued','running')",episodeId);
}
async function planCopy(db:BackendDatabase,dramaId:string,mediaRoot:string|null):Promise<Plan>{
    const {auditEpisodeAssetMigration}=await import("../drama/episode-asset-migration-audit.js");
    const {readRawProject}=await import("../stores/canvas-project-storage.js");
    const {decodeStoredJson}=await import("../json-storage.js");
    const {directorHash}=await import("../drama/director.js");
    const {isSubjectPromptAssembly,productionEntities}=await import("@basketikun/canvas-agent/drama/production-contract");
    const {imageStorageKey}=await import("../drama/reference-storage.js");
    const actions:Action[]=[];
    const report=auditEpisodeAssetMigration(db,dramaId,{verifyImage:key=>verifyMedia(db,key,mediaRoot)});
    for(const ep of report.episodes){
        if(ep.issue)continue;
        const episode=db.getDramaEpisode(ep.episodeId)!;
        if(!episode.canvasId)continue;
        const canvasId=episode.canvasId;
        const raw=db.db.prepare("SELECT * FROM episode_productions WHERE episode_id=?").get(ep.episodeId)!;
        const draft=decodeStoredJson<Row>(raw.draft_json),director=draft.director,source=director?.source;
        const project=readRawProject(db.db,canvasId),nodes=rows(project?.nodes);
        const busy=containsActiveWork(db,ep.episodeId,canvasId,dramaId)||nodes.some(n=>
            ["queued","running","loading","generating","awaiting_confirmation"].includes(n.metadata?.status)||
            rows(n.metadata?.segments).some(c=>["queued","running","loading","generating","awaiting_confirmation"].includes(c.status)));
        for(const a of ep.assets){
            if(a.status!=="verified_source_candidate")continue;
            const blockers:string[]=[];
            // The common decoder is already used above. Legacy projection mirrors still need
            // their own migration; do not conflate decoding with identity repair.
            if(!source||!isSubjectPromptAssembly(source)||director.sourceHash!==directorHash(source)||
                ["scenes","shots","clipGroups"].some(k=>Object.hasOwn(draft,k)))blockers.push("SOURCE_FORMAT_REVIEW");
            if(raw.published_version||director?.workflow?.finalResource||director?.executionAuthorized||director?.workflow?.currentWork||
                Object.keys(director?.workflow?.sceneWorks||{}).length||busy)blockers.push("ACTIVE_OR_FROZEN_SOURCE");
            const node=nodes.find(n=>n.id===a.nodeId),ref=node?.metadata?.sharedAssetReference;
            // An actual formal reference already exists. An origin receipt or a
            // candidate name, even a same-bytes local image, is not enough.
            if(!ref?.writeThrough||Object.keys(ref.edits||{}).length||node?.metadata?.sharedAssetOrigin||
                !["dramaId","assetId","sourceProjectId","sourceNodeId"].every(k=>ref[k]===a.canonical[k]))blockers.push("FORMAL_REFERENCE_REQUIRED");
            const entity=source&&productionEntities(source,{kind:"episode",id:ep.episodeId}).filter(e=>e.kind===a.kind&&e.entityId===a.entityId&&e.assetIds.length===1&&e.assetIds[0]===a.assetId);
            if(!entity||entity.length!==1)blockers.push("ENTITY_AMBIGUOUS");
            const sourceNode=rows(readRawProject(db.db,a.canonical.sourceProjectId)?.nodes).find(n=>n.id===a.canonical.sourceNodeId);
            if(sourceNode?.type!==a.kind||rows(sourceNode?.metadata?.characterImages).length>1||rows(sourceNode?.metadata?.sceneImages).length>1||
                rows(node?.metadata?.characterImages).length>1||rows(node?.metadata?.sceneImages).length>1)blockers.push("SOURCE_OR_LOCAL_MULTIPLE_LOOKS");
            const resolved=rows(db.getCanvasProject(canvasId)?.nodes).find(n=>n.id===a.nodeId);
            const key=imageStorageKey(sourceNode?.metadata||{});
            const cached=imageStorageKey(node?.metadata||{});
            const images=rows(sourceNode?.metadata?.characterImages).concat([sourceNode?.metadata?.sceneImage,sourceNode?.metadata?.propImage].filter(Boolean));
            if(images.some(img=>(img.url||img.content||img.dataUrl)&&!img.storageKey))blockers.push("UNARCHIVED_MEDIA");
            if(rows(source?.subject_registry).some(s=>rows(s.pictureBindings).some(p=>String(p.assetId||"").split(":selection:")[0]===a.assetId&&p.selection?.mode==="selected_result")))blockers.push("PINNED_PICTURES");
            if(!resolved||resolved.metadata?.sharedAssetMissing||imageStorageKey(resolved.metadata||{})!==key||
                (cached&&cached!==key)||!verifyMedia(db,key,mediaRoot))blockers.push("MEDIA_NOT_PROVEN");
            if(entity?.length===1&&(entity[0].name!==String(resolved?.metadata?.[a.kind+"Name"]||resolved?.title||"")||
                entity[0].description!==String(resolved?.metadata?.[a.kind+"Description"]||"")))blockers.push("ENTITY_CONTENT_DIFFERS");
            const asset=director?.assets?.[a.assetId];
            if(asset&&(asset.nodeId&&asset.nodeId!==a.nodeId||asset.sharedSource||asset.storageKey&&asset.storageKey!==key))blockers.push("ASSET_CACHE_CONFLICT");
            const others=rows(source?.asset_plan).filter(p=>String(p.id||p.asset_id)!==a.assetId&&p.sharedSource?.sourceProjectId===a.canonical.sourceProjectId&&p.sharedSource?.sourceNodeId===a.canonical.sourceNodeId);
            const carriers=nodes.filter(n=>n.metadata?.sharedAssetReference?.sourceProjectId===a.canonical.sourceProjectId&&n.metadata?.sharedAssetReference?.sourceNodeId===a.canonical.sourceNodeId);
            if(others.length||carriers.length!==1)blockers.push("SOURCE_OCCUPIED");
            if(rows(source?.asset_cards).some(c=>String(c.id||c.asset_id)===a.assetId&&c.sharedSource))blockers.push("LEGACY_CARD_SOURCE_REVIEW");
            if(db.db.prepare("SELECT 1 FROM shared_asset_projection_outbox WHERE project_id=? AND node_id=?").get(a.canonical.sourceProjectId,a.canonical.sourceNodeId)||
                db.db.prepare("SELECT 1 FROM shared_asset_image_intents WHERE project_id=? AND node_id=? AND state='submitting'").get(a.canonical.sourceProjectId,a.canonical.sourceNodeId)||
                db.listActiveTaskBindings().some(t=>t.projectId===a.canonical.sourceProjectId))blockers.push("SHARED_SOURCE_BUSY");
            if(blockers.length){a.rehearsalBlockers=blockers;continue;}
            actions.push({episodeId:ep.episodeId,revision:ep.revision!,canvasId,assetId:a.assetId,entityId:a.entityId,nodeId:a.nodeId,source:a.canonical,identityRevision:a.identityRevision,sourceRevision:a.sourceRevision});
        }
    }
    return {version:1,dramaId,actions,reports:report,baseline:businessHash(db.db)};
}
export async function prepareEpisodeCopy(source:string,directory:string,dramaId:string,mediaRoot?:string){
    if(!dramaId.trim())throw Error("Specify one exact drama ID");
    const src=fs.realpathSync(source),root=path.resolve(directory);
    fs.mkdirSync(root,{mode:0o700});
    const dir=fs.realpathSync(root),reader=readOnly(src);
    let backup:string;
    try{
        if(reader.prepare("SELECT MAX(version) AS n FROM schema_migrations").get()?.n!==DATABASE_SCHEMA_VERSION)throw Error("Requires current schema, source will not be upgraded");
        backup=createDatabaseSnapshot(reader,path.join(dir,"rehearsal.sqlite"),"episode-backup");
    }finally{reader.close();}
    const check=readOnly(backup);try{integrity(check);}finally{check.close();}
    const temporary=path.join(dir,"planning.sqlite");
    fs.copyFileSync(backup,temporary,fs.constants.COPYFILE_EXCL);
    const media=mediaRoot?fs.realpathSync(mediaRoot):null;
    const db=await openCopy(temporary,path.join(dir,"runtime"));
    let plan:Plan;
    try{plan=await planCopy(db,dramaId,media);}finally{db.close();}
    const backupHash=fileHash(backup),planHash=digest(plan);
    const conf:Manifest={directory:dir,dramaId,backup:path.basename(backup),backupHash,planHash,mediaRoot:media};
    writeJson(path.join(dir,"manifest.json"),conf);writeJson(path.join(dir,"plan.json"),plan);
    return {workspace:dir,planHash,backupHash,actions:plan.actions.length};
}
function openManifest(directory:string,dramaId:string,planHash:string,backupHash:string) {
    const dir=fs.realpathSync(directory);
    const conf=JSON.parse(fs.readFileSync(regular(path.join(dir,"manifest.json")),"utf8")) as Manifest;
    const plan=JSON.parse(fs.readFileSync(regular(path.join(dir,"plan.json")),"utf8")) as Plan;
    if(conf.directory!==dir||conf.dramaId!==dramaId||plan.dramaId!==dramaId||plan.version!==1||
        !/^[a-f0-9]{64}$/.test(backupHash)||conf.backupHash!==backupHash||conf.planHash!==planHash||digest(plan)!==planHash||
        !/^rehearsal\.sqlite\.episode-backup-[\da-f-]+\.sqlite$/.test(conf.backup))throw Error("Prepared workspace scope, plan or backup digest mismatch");
    const backup=regular(path.join(dir,conf.backup));if(fileHash(backup)!==backupHash)throw Error("Backup digest mismatch");
    return {dir,conf,plan,backup};
}
export async function applyEpisodeCopy(directory:string,dramaId:string,planHash:string,backupHash:string) {
    const {dir,conf,plan,backup}=openManifest(directory,dramaId,planHash,backupHash);
    if(!plan.actions.length)throw Error("No proved formal-reference repair candidates");
    const output=path.join(dir,"applied.sqlite");
    if(fs.existsSync(output)){
        const receipt=JSON.parse(fs.readFileSync(regular(path.join(dir,"applied.json")),"utf8"));
        if(receipt.planHash!==planHash||receipt.sha256!==fileHash(regular(output)))throw Error("Applied copy changed; keep it and prepare another workspace");
        return {status:"already-applied",actions:plan.actions.length};
    }
    const staged=path.join(dir,"apply-staging.sqlite");
    fs.copyFileSync(backup,staged,fs.constants.COPYFILE_EXCL);
    const db=await openCopy(staged,path.join(dir,"runtime"));
    const {EpisodeProductionService}=await import("../drama/production.js");
    const {readRawProject}=await import("../stores/canvas-project-storage.js");
    const {decodeStoredJson,storedJsonText}=await import("../json-storage.js");
    const {resolveExactSharedIdentity}=await import("../drama/shared-identity.js");
    const {sharedSourceOfAsset}=await import("../drama/pipeline-asset-image.js");
    try{
        if(digest(await planCopy(db,dramaId,conf.mediaRoot))!==planHash)throw Error("Prepared proof is stale; re-audit");
        // Every old frozen row and source/project outside the repaired episode
        // stays byte-for-byte intact; the ordinary edit may append receipts.
        const affected=new Set(plan.actions.map(a=>a.episodeId)),affectedCanvas=new Set(plan.actions.map(a=>a.canvasId));
        const frozenTables=["assets","shared_asset_identities","shared_asset_aliases","shared_asset_entity_links","media_files","tasks","generation_logs","episode_production_versions","episode_production_batches","episode_production_runs","drama_episodes","drama_pipeline_jobs","local_asset_image_intents","shared_asset_image_intents","canvas_production_versions","scene_production_versions","production_task_bindings","clip_video_versions","production_scene_archives","shared_asset_projection_outbox","shared_asset_projection_jobs","shared_asset_projection_cursors","director_source_migrations"];
        const immutable=()=>digest([...frozenTables.map(t=>db.db.prepare("SELECT * FROM "+t+" ORDER BY rowid").all()),
            db.db.prepare("SELECT * FROM episode_productions ORDER BY episode_id").all().filter(r=>!affected.has(String(r.episode_id))),
            db.db.prepare("SELECT * FROM canvas_nodes ORDER BY project_id,ordinal").all().filter(r=>!affectedCanvas.has(String(r.project_id))),
            db.db.prepare("SELECT * FROM canvas_connections ORDER BY project_id,ordinal").all()]);
        const historyTables=["episode_production_operations","canvas_operation_batches","scene_production_operations","canvas_production_operations","production_operation_keys","production_source_lifecycle_events","production_source_lifecycle_floors"];
        const priorHistory=historyTables.map(table=>({table,rows:db.db.prepare("SELECT rowid AS rehearsal_rowid,* FROM "+table+" ORDER BY rowid").all()}));
        const before=immutable(),service=new EpisodeProductionService(db);
        for(const episodeId of affected){
            const actions=plan.actions.filter(a=>a.episodeId===episodeId),a=actions[0];
            // The ordinary production service currently reads TEXT. On this disposable
            // staging DB only, losslessly unwrap the validated draft before the formal edit.
            // The original BLOB and its uncheckpointed WAL remain in the immutable backup.
            const encoded=db.db.prepare("SELECT revision,draft_json,published_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId)!;
            if(typeof encoded.draft_json!=="string"){
                if(encoded.revision!==a.revision||encoded.published_json!==null||encoded.archived_at!==null)throw Error("Compressed draft is no longer eligible");
                const text=storedJsonText(encoded.draft_json);
                if(!same(JSON.parse(text),decodeStoredJson(encoded.draft_json)))throw Error("Draft codec round-trip failed");
                const updated=db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=? AND revision=? AND draft_json=?").run(text,episodeId,a.revision,encoded.draft_json);
                if(updated.changes!==1)throw Error("Compressed draft changed before formal edit");
            }
            const sourceBefore=decodeStoredJson<Row>(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId)!.draft_json).director.source;
            const expected=structuredClone(sourceBefore);
            const canvasBefore=readRawProject(db.db,a.canvasId);
            const beforeRecord=decodeStoredJson<Row>(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId)!.draft_json);
            const projectedBefore=db.getCanvasProject(a.canvasId);
            for(const action of actions){
                const proof=resolveExactSharedIdentity(db,{...action.source,kind:rows(expected.asset_plan).find(p=>String(p.id||p.asset_id)===action.assetId)!.kind,consumerOwner:{kind:"episode",id:episodeId}});
                if(proof.status!=="resolved"||proof.identityRevision!==action.identityRevision||proof.sourceRevision!==action.sourceRevision)throw Error("Source revision changed");
                rows(expected.asset_plan).find(p=>String(p.id||p.asset_id)===action.assetId)!.sharedSource=action.source;
            }
            const saved=await service.edit(episodeId,{operationId:"episode-rehearsal:"+planHash+":"+episodeId,expectedRevision:a.revision,
                ops:actions.map(action=>({type:"patch_director_source",entity:"asset",id:action.assetId,patch:{sharedSource:action.source}}))});
            const afterRecord=decodeStoredJson<Row>(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId)!.draft_json);
            const sourceAfter=afterRecord.director.source;
            if(!same(beforeRecord.director.shotInputs,afterRecord.director.shotInputs)||
                !same(beforeRecord.director.boundaries,afterRecord.director.boundaries))throw Error("Existing Shot inputs or boundaries changed");
            if(saved.revision!==a.revision+1||saved.published||!same(sourceAfter,expected))throw Error("Formal edit changed unrelated source content");
            const canvasAfter=readRawProject(db.db,a.canvasId);
            const geometry=(p:unknown)=>rows((p as Row)?.nodes).map(n=>({id:n.id,type:n.type,position:n.position,width:n.width,height:n.height}));
            if(!same(geometry(canvasBefore),geometry(canvasAfter)))throw Error("Formal edit changed existing node membership or layout");
            const targetNodes=new Set(actions.map(x=>x.nodeId));
            if(!same(rows(canvasBefore?.nodes).filter(n=>!targetNodes.has(n.id)),rows(canvasAfter?.nodes).filter(n=>!targetNodes.has(n.id))))throw Error("Unrelated canvas nodes changed");
            const projectedAfter=db.getCanvasProject(a.canvasId);
            const {assetField,sharedAssetFields}=await import("@basketikun/canvas-agent/shared-asset-reference");
            for(const action of actions){
                const prev=rows(projectedBefore?.nodes).find(n=>n.id===action.nodeId),next=rows(projectedAfter?.nodes).find(n=>n.id===action.nodeId);
                if(!prev||!next||sharedAssetFields(prev.type).some(k=>!same(assetField(prev as any,k),assetField(next as any,k))))throw Error("Existing selected asset content changed");
            }
            for(const action of actions)if(!same(sharedSourceOfAsset(db,episodeId,action.assetId),{sourceProjectId:action.source.sourceProjectId,sourceNodeId:action.source.sourceNodeId}))throw Error("Source was not adopted by production reader");
        }
        if(immutable()!==before)throw Error("Frozen history, media, task, or unrelated project changed");
        for(const h of priorHistory)for(const old of h.rows){
            if(!same(old,db.db.prepare("SELECT rowid AS rehearsal_rowid,* FROM "+h.table+" WHERE rowid=?").get(old.rehearsal_rowid)))throw Error("An existing history receipt changed: "+h.table);
        }
        integrity(db.db);
        if(db.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy!==0)throw Error("Staging WAL is still busy");
    }finally{db.close();}
    // Publish only a successfully validated isolated copy; never replace a file.
    fs.linkSync(staged,output);fs.unlinkSync(staged);
    writeJson(path.join(dir,"applied.json"),{planHash,backupHash,sha256:fileHash(output),actions:plan.actions.length});
    return {status:"applied-to-copy",actions:plan.actions.length,sha256:fileHash(output)};
}
export function rollbackEpisodeCopy(directory:string,dramaId:string,planHash:string,backupHash:string){
    const {dir,backup}=openManifest(directory,dramaId,planHash,backupHash);
    // Preserve the applied artifact and any later edits. Rollback is the exact
    // verified original database in a new file, never an in-place overwrite.
    const restored=path.join(dir,"restored.sqlite");
    if(fs.existsSync(restored)){if(fileHash(regular(restored))!==backupHash)throw Error("Restored copy already changed");return {status:"already-restored",sha256:backupHash};}
    fs.copyFileSync(backup,restored,fs.constants.COPYFILE_EXCL);
    if(fileHash(restored)!==backupHash)throw Error("Restored copy digest mismatch");
    return {status:"restored-copy",sha256:backupHash};
}
async function cli(args:string[]){
    const [command,...rest]=args;
    const {values:v}=parseArgs({args:rest,strict:true,options:{db:{type:"string"},workspace:{type:"string"},drama:{type:"string"},"media-root":{type:"string"},"expect-hash":{type:"string"},backup:{type:"string"}}});
    const req=(value:string|undefined,name:string)=>{if(!value)throw Error("Missing --"+name);return value;};
    const workspace=req(v.workspace,"workspace"),drama=req(v.drama,"drama");
    if(command==="prepare")return prepareEpisodeCopy(req(v.db,"db"),workspace,drama,v["media-root"]);
    if(v.db||v["media-root"])throw Error("Apply/rollback cannot accept source or media paths");
    if(command==="apply"||command==="rollback")return (command==="apply"?applyEpisodeCopy:rollbackEpisodeCopy)(workspace,drama,req(v["expect-hash"],"expect-hash"),req(v.backup,"backup"));
    throw Error("Use prepare, apply or rollback");
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))cli(process.argv.slice(2)).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e instanceof Error?e.message:String(e));process.exitCode=1;});

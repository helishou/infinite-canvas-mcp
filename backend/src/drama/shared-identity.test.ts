import {encodeStoredJson} from "../json-storage.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import sharp from "sharp";
import {inspectConfirmedPortrait} from "./portrait-visual-evidence.js";
import path from "node:path";
import os from "node:os";
import {DatabaseSync} from "node:sqlite";
import {BackendDatabase, type Asset} from "../db.js";
import {ensureProductionCanvas} from "./production-canvas.js";
import {sourceOf} from "../canvas/drama-asset-library.js";
import {registerPrimaryEntity,resolveExactSharedIdentity,searchSharedIdentityCandidates} from "./shared-identity.js";
import {requireNewSharedAssetSource,sharedAssetVersionsForAsset,resolveSharedIdentity,sharedAssetNodeMatchesVerifiedSource} from "./shared-assets.js";
const folder = (db:BackendDatabase,id="drama")=>db.upsertCanvasFolder({id,name:id,isDrama:true,createdAt:"now"});
const asset=(id:string,kind="character"):Asset=>({id,kind,title:"凤凌霄",dramaId:"drama",coverUrl:"",tags:[],folderId:null,note:null,source:"studio",metadata:{},data:{description:"景",images:[{storageKey:"image:same"}]},createdAt:"now",updatedAt:"now"});
const count=(db:BackendDatabase,table:string)=>db.db.prepare("SELECT count(*) AS n FROM "+table).get()!.n;

test("exact address, different namespaces, ambiguity, flat aliases and duplicate proof; source revisions survive unrelated changes and restart",t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"id-proof-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const filename=path.join(dir,"runtime.sqlite");let db=new BackendDatabase(filename);
 try {
  folder(db);folder(db,"other");const other=ensureProductionCanvas(db,"shared-assets","other");
  const a=sourceOf(db.upsertAsset(asset("MANUAL_A")))!,b=sourceOf(db.upsertAsset(asset("MANUAL_B")))!;
  db.upsertAsset(asset("SCENE","scene"));const owner={kind:"canvas" as const,id:a.sourceProjectId};
  const exact=(input:Partial<Parameters<typeof resolveExactSharedIdentity>[1]>)=>resolveExactSharedIdentity(db,{consumerOwner:owner,kind:"character",...input});
  assert.equal(searchSharedIdentityCandidates(db,{consumerOwner:owner,kind:"character",name:"凤凌霄"}).length,2);
  assert.equal(exact({}).status,"missing");assert.equal(resolveSharedIdentity(db,"drama","character","凤凌霄"),undefined);
  assert.equal(exact({...a,assetId:b.assetId}).status,"conflict");assert.equal(exact({...a,assetId:"not-a-real-id"}).status,"conflict");
  assert.equal(exact({...a,consumerOwner:{kind:"canvas",id:other.project.id}}).status,"forbidden");
  assert.notEqual(exact({...a,kind:"scene"}).status,"resolved");
  db.db.exec("BEGIN");registerPrimaryEntity(db,"character",a,"ACTOR_ID");
  db.db.prepare("INSERT INTO shared_asset_aliases VALUES(?,?,?,?,?,?,?)").run("drama","character","asset","","legacy-A","MANUAL_A","proven legacy row");
  db.db.prepare("INSERT INTO shared_asset_aliases VALUES(?,?,?,?,?,?,?)").run("drama","character","node",a.sourceProjectId,"old-node","MANUAL_A","verified address");
  db.db.exec("COMMIT");
  const ev=exact({entityRef:{kind:"character",id:"ACTOR_ID"},assetId:"legacy-A",sourceProjectId:a.sourceProjectId,sourceNodeId:"old-node"});
  assert.equal(ev.status,"resolved");if(ev.status!=="resolved")return;
  assert.deepEqual(ev.canonical,a);assert.equal(ev.matchedBy,"verified-alias");
  const match=(node:any,source=a)=>sharedAssetNodeMatchesVerifiedSource(db,a.sourceProjectId,"character",node,source);
  const ref={...a,assetId:"legacy-A"};
  assert.ok(match({metadata:{sharedAssetReference:ref}}));
  assert.ok(match({metadata:{sharedAssetReference:ref,sharedAssetOrigin:{...a,sourceNodeId:"old-node"}}}));
  assert.ok(match({metadata:{sharedAssetReference:a}},ref));
  assert.equal(match({metadata:{sharedAssetReference:ref,sharedAssetOrigin:b}}),false);
  assert.equal(match({metadata:{sharedAssetReference:{...ref,assetId:"unverified"}}}),false);
  assert.equal(match({metadata:{sharedAssetReference:{...ref,sourceNodeId:b.sourceNodeId}}}),false);
  assert.equal(match({metadata:{sharedAssetReference:ref,sharedAssetOrigin:{...a,sourceProjectId:other.project.id}}}),false);
  for(const [id,target] of [["MANUAL_A","MANUAL_A"],["MANUAL_B","MANUAL_A"],["chain","legacy-A"]])assert.throws(()=>db.db.prepare("INSERT INTO shared_asset_aliases VALUES(?,?,?,?,?,?,?)").run("drama","character","asset","",id,target,"bad"));
  db.applyCanvasProjectOperations(b.sourceProjectId,undefined,[{type:"update_node",id:b.sourceNodeId,metadata:{characterDescription:"别处改动"}}]);
  assert.deepEqual(exact({assetId:a.assetId}),{...ev,matchedBy:"canonical"});
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterDescription:"新的"}}]);
  const changed=exact({...a});assert.equal(changed.status,"resolved");if(changed.status==="resolved")assert.ok(changed.sourceRevision>ev.sourceRevision);
  db.close();db=new BackendDatabase(filename);
  assert.deepEqual(exact(a),changed);assert.equal(count(db,"shared_asset_identities"),3);
  assert.throws(()=>db.deleteAsset(a.assetId));
 }finally{db.close();}
});

test("existing ordinary shared card saved into library keeps original physical node, canonical, geometry and history",()=>{
 const db=new BackendDatabase(":memory:");try{
  folder(db);const {project}=ensureProductionCanvas(db,"shared-assets","drama");
  const node={type:"add_node" as const,id:"local-card",nodeType:"character",position:{x:345,y:321},metadata:{characterName:"凤凌霄",generatedImageHistory:[{storageKey:"image:keep",taskId:"past"}]}};
  db.applyCanvasProjectOperations(project.id,undefined,[node]);
  const first=db.listSharedAssetRecordsForProject(project.id)[0];
  const command={operationId:"save-explicit",canvasSource:{projectId:project.id,nodeId:node.id}};
  const a=db.upsertAsset(asset("new-directory-id"),command);const replay=db.upsertAsset(asset("new-directory-id"),command);
  assert.equal(a.id,first.id);assert.equal(replay.id,first.id);
  assert.equal(db.listSharedAssetRecordsForProject(project.id).length,1);
  const list=db.getCanvasProject(project.id)!.nodes as any[];assert.equal(list.length,1);assert.deepEqual(list[0].position,node.position);
  assert.deepEqual(list[0].metadata.generatedImageHistory,node.metadata.generatedImageHistory);
  const r=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:project.id},kind:"character",assetId:"new-directory-id"});
  assert.equal(r.status,"resolved");if(r.status==="resolved")assert.equal(r.canonical.assetId,first.id);
 }finally{db.close();}
});

test("insert failure after materialisation rolls back canonical, directory, canvas, outbox and receipt together",()=>{
 const db=new BackendDatabase(":memory:");try{
  folder(db);const p=ensureProductionCanvas(db,"shared-assets","drama").project;
  const before=["shared_asset_identities","assets","shared_library_receipts","canvas_operation_batches","shared_asset_projection_outbox"].map(t=>count(db,t));
  db.db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON shared_library_receipts BEGIN SELECT RAISE(ABORT,'fixture only'); END");
  assert.throws(()=>db.upsertAsset(asset("A"),{operationId:"fault"}),/fixture only/);
  assert.deepEqual(["shared_asset_identities","assets","shared_library_receipts","canvas_operation_batches","shared_asset_projection_outbox"].map(t=>count(db,t)),before);
  assert.deepEqual(db.getCanvasProject(p.id)!.nodes,[]);
  db.db.exec("DROP TRIGGER fail_receipt");
  db.upsertAsset(asset("A"),{operationId:"fault"});assert.equal(count(db,"shared_asset_identities"),1);
 }finally{db.close();}
});

test("v54 additive upgrade does not classify old records; no writing or guessing on read",t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"legacy-id-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const filename=path.join(dir,"runtime.sqlite");let db=new BackendDatabase(filename);
 folder(db);const a=sourceOf(db.upsertAsset(asset("old")))!;
 db.close();
 const old=new DatabaseSync(filename);
 old.exec("DROP TABLE shared_asset_entity_links;DROP TABLE shared_asset_aliases;DROP TABLE shared_asset_identities;DROP TABLE episode_structure_operations;DROP TABLE clip_media_inheritances;UPDATE schema_migrations SET version=54 WHERE version=56");
 const before=old.prepare("SELECT * FROM assets").all(),nodes=old.prepare("SELECT * FROM canvas_nodes").all();old.close();
 db=new BackendDatabase(filename);
 try{
  assert.equal(count(db,"shared_asset_identities"),0);
  assert.equal(resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:a.sourceProjectId},kind:"character",...a}).status,"resolved");
  assert.equal(count(db,"shared_asset_identities"),0);
  assert.deepEqual(db.db.prepare("SELECT * FROM assets").all(),before);assert.deepEqual(db.db.prepare("SELECT * FROM canvas_nodes").all(),nodes);
 }finally{db.close();}
});

test("old versions are read by verified address, with original id; contradictory new bindings are rejected",()=>{
 const db=new BackendDatabase(":memory:");try {
  folder(db);const a=sourceOf(db.upsertAsset(asset("C")))!,b=sourceOf(db.upsertAsset(asset("OTHER")))!;
  db.db.prepare("INSERT INTO drama_asset_versions(id,drama_id,asset_id,source_project_id,source_node_id,source_version,storage_key,sha256,snapshot_json,evidence,created_at) VALUES('prev','drama','FORMAL',?,?,3,'image:prev','sample','{}','','old')").run(a.sourceProjectId,a.sourceNodeId);
  assert.equal(sharedAssetVersionsForAsset(db,"drama","C")[0].assetId,"FORMAL");
  assert.deepEqual(sharedAssetVersionsForAsset(db,"drama","OTHER"),[]);
  assert.deepEqual(requireNewSharedAssetSource(db,a.sourceProjectId,a,"character"),a);
  assert.throws(()=>requireNewSharedAssetSource(db,a.sourceProjectId,{...a,assetId:b.assetId},"character"),/无法验证/);
  assert.throws(()=>db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','node','foreign','old','C','bad')").run());
  db.db.prepare("INSERT INTO production_clip_source_dependencies VALUES('episode','fake-archived','clip',?,?,'bind','FORMAL','S','identity')").run(b.sourceProjectId,b.sourceNodeId);
  assert.throws(()=>db.deleteAsset("OTHER"),/共享素材/);
 }finally {db.close();}
});

test("an unowned director layout projection never mints its own directory ID; the formal plan source uses its declared asset ID",()=>{
 const db=new BackendDatabase(":memory:");try {
  folder(db);const p=ensureProductionCanvas(db,"shared-assets","drama").project;
  const formal={ownerKind:"canvas",ownerId:p.id,kind:"character",entityId:"FENG"};
  db.applyCanvasProjectOperations(p.id,undefined,[{type:"add_node",id:"render-only",nodeType:"character",metadata:{
   productionEntity:formal,productionLayoutUnitId:"entity:character:FENG",directorNodeRole:"projection"}}],{runtimeWrite:true});
  db.applyCanvasProjectOperations(p.id,undefined,[{type:"add_node",id:"production-entity-legacy-format",nodeType:"character",metadata:{productionEntity:formal}}],{runtimeWrite:true});
  assert.equal(db.listSharedAssetRecordsForProject(p.id).length,0); assert.equal(count(db,"shared_asset_identities"),0);
  db.applyCanvasProjectOperations(p.id,undefined,[{type:"add_node",id:"authored-card",nodeType:"character",metadata:{
   productionEntity:formal,productionLayoutUnitId:"entity:character:FENG",directorNodeRole:"formal-source",directorSourceAssetId:"MANUAL_FENG"}}],{runtimeWrite:true});
  assert.deepEqual(db.listSharedAssetRecordsForProject(p.id).map(a=>a.id),["MANUAL_FENG"]);
  db.applyCanvasProjectOperations(p.id,undefined,[{type:"update_node",id:"render-only",metadata:{characterDescription:"re-render"}}]);
  assert.equal(count(db,"shared_asset_identities"),1);
  assert.throws(()=>db.applyCanvasProjectOperations(p.id,undefined,[{type:"update_node",id:"render-only",metadata:{directorNodeRole:"formal-source",directorSourceAssetId:"FAKE"}}]));
 }finally {db.close();}
});

test("canvas editor reads active draft defaults from packed SQLite storage",()=>{
 const db=new BackendDatabase(":memory:");try {
  folder(db);const p=ensureProductionCanvas(db,"shared-assets","drama").project;
  const doc={settings:{},director:{assets:{hero:{nodeId:"node-hero"}},source:{},extra:"A".repeat(300_000)}};
  const stored=encodeStoredJson(doc); assert.ok(stored instanceof Uint8Array);
  db.db.prepare("INSERT INTO canvas_productions(project_id,draft_json,revision,published_version,updated_at) VALUES(?,?,1,0,'now')").run(p.id,stored);
  assert.ok(Object.hasOwn(db.canvasEditorDefaults(p.id).canvasImageModels as Record<string,unknown>,"node-hero"));
 }finally{db.close();}
});

test("legacy self-pointing projection with formal source elsewhere stays unresolved on read and edit",()=>{
 const db=new BackendDatabase(":memory:");try{
  folder(db);
  const canonical=sourceOf(db.upsertAsset(asset("canonical")))!;
  const p=canonical.sourceProjectId;
  const owner={kind:"canvas" as const,id:p};
  const formal={ownerKind:"canvas",ownerId:p,kind:"character",entityId:"E"};
  db.applyCanvasProjectOperations(p,undefined,[{type:"add_node",id:"legacy-projection",nodeType:"character",title:"凤凌霄",
   metadata:{productionEntity:formal,directorNodeRole:"projection",characterName:"凤凌霄"}}],{runtimeWrite:true});
  // Simulate a pre-v55 self-pointer, not a new writer's registration.
  const node=db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(p,"legacy-projection");
  const raw=JSON.parse(String(node!.node_json));raw.metadata.sharedLibraryAssetId="legacy";
  delete raw.metadata.directorNodeRole; // legacy nodes did not yet have a role flag
  db.db.prepare("UPDATE canvas_nodes SET node_json=? WHERE project_id=? AND node_id=?").run(JSON.stringify(raw),p,"legacy-projection");
  const declared={dramaId:"drama",assetId:"legacy",sourceProjectId:p,sourceNodeId:"legacy-projection"};
  db.upsertAssetRecord({...asset("legacy"),data:{},metadata:{sharedAssetSource:declared}});
  const director={assets:{plan:{nodeId:"legacy-projection"}},source:{asset_plan:[{id:"plan",kind:"character",entity_id:"E",sharedSource:canonical}]}};
  db.db.prepare("INSERT INTO canvas_productions(project_id,revision,draft_json,published_version,updated_at) VALUES(?,1,?,0,'now')").run(p,encodeStoredJson({director}));
  const exact=resolveExactSharedIdentity(db,{consumerOwner:owner,kind:"character",...declared});
  assert.equal(exact.status,"ambiguous");
  const countBefore=count(db,"shared_asset_identities");
  db.applyCanvasProjectOperations(p,undefined,[{type:"update_node",id:"legacy-projection",metadata:{characterDescription:"legacy edit"}}],{runtimeWrite:true});
  assert.equal(count(db,"shared_asset_identities"),countBefore);
  assert.throws(()=>db.upsertAsset({...asset("legacy"),data:{description:"should not become authority"}},{operationId:"legacy-write"}),/旧制作投影/);
  assert.equal(count(db,"shared_asset_identities"),countBefore);
  assert.equal(resolveExactSharedIdentity(db,{consumerOwner:owner,kind:"character",...canonical}).status,"resolved");
  assert.equal(db.getAssetRecord("legacy")?.metadata.sharedAssetSource.sourceNodeId,"legacy-projection");
 }finally{db.close();}
});

test("verified physical aliases do not expose a second editable source or send another generation",async ()=>{
 const db=new BackendDatabase(":memory:");try {
  folder(db);
  const c=sourceOf(db.upsertAsset(asset("authority")))!;
  const p=c.sourceProjectId,owner={kind:"canvas" as const,id:p};
  db.applyCanvasProjectOperations(p,undefined,[{type:"add_node",id:"old-card",nodeType:"character",title:"凤凌霄",metadata:{directorNodeRole:"projection",characterDescription:"historical"}}],{runtimeWrite:true});
  const old={...c,assetId:"old-directory",sourceNodeId:"old-card"};
  db.upsertAssetRecord({...asset("old-directory"),data:{},metadata:{sharedAssetSource:old}});
  db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','asset','','old-directory','authority','fixture')").run();
  db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','node',?,'old-card','authority','fixture')").run(p);
  assert.equal(searchSharedIdentityCandidates(db,{consumerOwner:owner,kind:"character",name:"凤凌霄"}).length,1);
  assert.deepEqual(db.listAssets({dramaId:"drama"}).map(a=>a.id),["authority"]);
  assert.equal(db.listAssetsPage({dramaId:"drama"}).total,1);
  assert.equal(db.getAsset("old-directory")?.data.description,"景");
  const revision=db.getCanvasProjectRevision(p);
  assert.throws(()=>db.applyCanvasProjectOperations(p,undefined,[{type:"update_node",id:"old-card",metadata:{characterDescription:"bad"}}]),/权威源节点/);
  assert.throws(()=>db.applyCanvasProjectOperations(p,undefined,[{type:"delete_node",ids:["old-card"]}],{runtimeWrite:true}),/权威源节点/);
  assert.throws(()=>db.upsertAsset({...asset("old-directory"),data:{description:"bad"}}),/权威素材/);
  assert.throws(()=>db.deleteAsset("old-directory"),/保留用于追溯/);
  assert.equal(db.getCanvasProjectRevision(p),revision);
  const {createStores}=await import("../stores/index.js");
  const {prepareCanvasGenerationTarget}=await import("../canvas/generation-target.js");
  assert.throws(()=>prepareCanvasGenerationTarget(createStores(db),{mode:"image",model:"test",prompt:"test",projectId:p,nodeId:"old-card"},"fixture"),/权威源节点/);
  db.applyCanvasProjectOperations(p,undefined,[{type:"update_node",id:c.sourceNodeId,metadata:{characterDescription:"new authoritative content"}}]);
  assert.equal(db.getAsset("old-directory")?.data.description,"new authoritative content");
  db.applyCanvasProjectOperations(p,undefined,[{type:"update_node",id:"old-card",patch:{position:{x:80,y:90}}}]);
  const physical=JSON.parse(String(db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id='old-card'").get(p)?.node_json));
  assert.equal(physical.metadata.characterDescription,"historical");
  assert.equal(physical.metadata.sharedAssetHistoricalAlias,undefined);
  assert.deepEqual(physical.position,{x:80,y:90});
  // A portable copy or an untrusted seed cannot carry the server-only read marker.
  db.createCanvasProject({id:"ordinary",nodes:[{id:"fake",type:"character",metadata:{sharedAssetHistoricalAlias:true}}],connections:[]});
  assert.equal((db.getCanvasProject("ordinary")!.nodes as any[])[0].metadata.sharedAssetHistoricalAlias,undefined);
  db.applyCanvasProjectOperations("ordinary",undefined,[{type:"add_node",id:"fake2",nodeType:"character",metadata:{sharedAssetHistoricalAlias:true}}]);
  assert.equal((db.getCanvasProject("ordinary")!.nodes as any[]).find(n=>n.id==="fake2").metadata.sharedAssetHistoricalAlias,undefined);
  assert.equal(count(db,"shared_asset_identities"),1);
 } finally{db.close();}
});

test("portrait authority is exact current canonical media evidence; same-name sources and replaced or unlocked portraits cannot inherit confirmation", t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"portrait-proof-")); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const db = new BackendDatabase(":memory:");
 try {
  folder(db); const a=sourceOf(db.upsertAsset(asset("A")))!; const b=sourceOf(db.upsertAsset(asset("B")))!;
  const add = (storageKey:string) => {const data=Buffer.from(storageKey);const filePath=path.join(dir,storageKey.replace(":","-")+".png"); fs.writeFileSync(filePath,data);
    const sha256=crypto.createHash("sha256").update(data).digest("hex");
    db.upsertMediaFile({storageKey,sha256,filePath,bytes:data.length,mimeType:"image/png",width:8,height:8,durationMs:null,createdAt:"now"});return sha256;};
  const digest=add("image:confirmed"); add("image:replaced"); add("image:outfit");
  const choices = [{id:"main",storageKey:"image:confirmed",locked:true},{id:"outfit",storageKey:"image:outfit",locked:true,outfit:"第二造型"}];
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:choices,characterPrimaryIndex:0}}]);
  db.applyCanvasProjectOperations(b.sourceProjectId,undefined,[{type:"update_node",id:b.sourceNodeId,metadata:{characterImages:[{storageKey:"image:confirmed"}],characterPrimaryIndex:0}}]);
  const read = (id:string) => searchSharedIdentityCandidates(db,{consumerOwner:{kind:"canvas",id:a.sourceProjectId},kind:"character"}).find(c=>c.assetId===id)!.portraitAuthority!;
  assert.equal(read(a.assetId).status,"confirmed"); assert.equal(read(a.assetId).primaryStorageKey,"image:confirmed");
  assert.equal(read(a.assetId).visualAnalysis,"unknown"); assert.deepEqual(read(a.assetId).portraits.map(p=>p.storageKey),["image:confirmed","image:outfit"]);
  assert.equal(read(b.assetId).status,"unconfirmed");
  db.db.prepare("INSERT INTO drama_asset_versions(id,drama_id,asset_id,source_project_id,source_node_id,source_version,storage_key,sha256,snapshot_json,evidence,created_at) VALUES('review','drama','A',?,?,1,'image:confirmed',?,'{}','reviewed','now')").run(a.sourceProjectId,a.sourceNodeId,digest);
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:[{id:"main",storageKey:"image:confirmed"}]}}]);
  assert.equal(read(a.assetId).portraits[0].confirmation,"reviewed");
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:[{id:"main",storageKey:"image:confirmed",locked:false}]}}]);
  assert.equal(read(a.assetId).status,"unconfirmed");
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:[{id:"main",storageKey:"image:replaced"}]}}]);
  assert.equal(read(a.assetId).status,"unconfirmed");
  fs.unlinkSync(db.getMediaFile("image:replaced")!.filePath);
  db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:[{id:"main",storageKey:"image:replaced",locked:true}]}}]);
  assert.equal(read(a.assetId).status,"unconfirmed","missing archive cannot be described as confirmed usable media");
 } finally { db.close(); }
});

test("portrait visual observation is opt-in, uses actual image bytes, and is scoped to exact canonical media", async t => {
 const db = new BackendDatabase(":memory:");
 t.after(()=>db.close());
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"portrait-visual-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 folder(db);
 const a=sourceOf(db.upsertAsset(asset("A")))!;
 const b=sourceOf(db.upsertAsset(asset("B")))!;
 const data=await sharp({create:{width:8,height:8,channels:3,background:"#b03040"}}).png().toBuffer();
 const mediaPath=path.join(dir,"actual.png");fs.writeFileSync(mediaPath,data);
 const sha256=crypto.createHash("sha256").update(data).digest("hex");
 db.upsertMediaFile({storageKey:"image:portrait",sha256,filePath:mediaPath,bytes:data.length,mimeType:"image/png",width:8,height:8,durationMs:null,createdAt:"now"});
 const images=[{id:"main",storageKey:"image:portrait",locked:true}];
 for(const source of [a,b]) db.applyCanvasProjectOperations(source.sourceProjectId,undefined,[{type:"update_node",id:source.sourceNodeId,metadata:{characterImages:images,characterPrimaryIndex:0}}]);
 db.setSetting("ai.config",{channels:[{id:"visual",baseUrl:"http://127.0.0.1:9999/v1",apiFormat:"openai-chat",models:[{name:"vision",capability:"text",supportsImages:true}]}]});
 const input={assetId:a.assetId,sourceProjectId:a.sourceProjectId,sourceNodeId:a.sourceNodeId,storageKey:"image:portrait",sha256,model:"visual::vision"};
 const read=(id:string)=>searchSharedIdentityCandidates(db,{consumerOwner:{kind:"canvas",id:a.sourceProjectId},kind:"character"}).find(c=>c.assetId===id)!.portraitAuthority!;
 assert.equal(read(a.assetId).visualAnalysis,"unknown");
 let calls=0;
 const request:Parameters<typeof inspectConfirmedPortrait>[3]=async (provider,prompt,imgs)=>{
   calls++;
   assert.equal(provider.id,"visual::vision");
   assert.doesNotMatch(prompt,/凤凌霄/);
   assert.equal(imgs.length,1);
   const actual=Buffer.from(imgs[0].split(",")[1],"base64");
   assert.equal((await sharp(actual).metadata()).format,"png");
   return JSON.stringify({face:"",hair:"",clothing:"",accessories:"",body:"",visibility:"test color tile",uncertainties:["no face"]});
 };
 const [first,duplicate]=await Promise.all([inspectConfirmedPortrait(db,"drama",input,request),inspectConfirmedPortrait(db,"drama",input,request)]);
 assert.deepEqual(first,duplicate);
 assert.equal(calls,1);
 assert.equal(read(a.assetId).visualAnalysis,"observed");
 assert.equal(read(a.assetId).visualEvidence?.semanticAuthority,"model_observation");
 assert.equal(read(b.assetId).visualAnalysis,"unknown","same image does not transfer observation to an unrelated source");
 assert.deepEqual(await inspectConfirmedPortrait(db,"drama",input,request),first);
 assert.equal(calls,1);
 await assert.rejects(inspectConfirmedPortrait(db,"wrong",input,request),/唯一/);
 const changed=await sharp({create:{width:8,height:8,channels:3,background:"#dddddd"}}).png().toBuffer();
 fs.writeFileSync(mediaPath,changed);
 const changedHash=crypto.createHash("sha256").update(changed).digest("hex");
 db.upsertMediaFile({storageKey:"image:portrait",sha256:changedHash,filePath:mediaPath,bytes:changed.length,mimeType:"image/png",width:8,height:8,durationMs:null,createdAt:"now"});
 assert.equal(read(a.assetId).visualAnalysis,"unknown");
 await assert.rejects(inspectConfirmedPortrait(db,"drama",input,request),/已变化/);
 assert.equal(calls,1);
 // A late model answer may not certify a media version changed during inspection.
 await assert.rejects(inspectConfirmedPortrait(db,"drama",{...input,sha256:changedHash},async (...args)=>{
   const response=await request(...args);
   db.applyCanvasProjectOperations(a.sourceProjectId,undefined,[{type:"update_node",id:a.sourceNodeId,metadata:{characterImages:[{...images[0],locked:false}]}}]);
   return response;
 }),/已变化/);
 assert.equal(read(a.assetId).visualAnalysis,"unknown");
});

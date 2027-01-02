import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { BackendDatabase } from "../db.js";
import express from "express";
import { once } from "node:events";
import { BackendEventBus } from "../events.js";
import { EpisodeProductionService } from "./production.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { importWorkAssets, type ImportWorkAssetsInput } from "./import-work-assets.js";

function registerImage(db: BackendDatabase, dir: string, storageKey: string, bytes: Buffer) {
    const file = path.join(dir, `${storageKey.replace(/[^a-z0-9]/gi, "_")}.png`);
    fs.writeFileSync(file, bytes);
    db.upsertMediaFile({ storageKey, filePath: file, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8,
        durationMs: null, createdAt: new Date().toISOString(), sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
}

function fixture() {
    const db = new BackendDatabase(":memory:");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-work-assets-"));
    registerImage(db, dir, "image:src", Buffer.from("source-image"));
    registerImage(db, dir, "image:old", Buffer.from("existing-image"));
    for (const id of ["src-drama", "target-drama"]) {
        db.upsertCanvasFolder({ id, name: id, isDrama: true, createdAt: new Date().toISOString() });
    }
    const sourceCanvas = ensureProductionCanvas(db, "shared-assets", "src-drama").project.id;
    db.applyCanvasProjectOperations(sourceCanvas, undefined, [{ type: "add_node", id: "src-char", nodeType: "character",
        title: "崇良", position: { x: 0, y: 0 }, width: 340, height: 360,
        metadata: { productionAssetId: "AC-SRC", characterName: "崇良", characterImages: [{ storageKey: "image:src" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    ensureProductionCanvas(db, "shared-assets", "target-drama");
    return { db, dir, sourceCanvas };
}

function input(overrides: Partial<ImportWorkAssetsInput> = {}): ImportWorkAssetsInput {
    return { sourceDramaId: "src-drama", assets: [{ sourceNodeId: "src-char", kind: "character", name: "崇良", storageKeys: ["image:src"] }], ...overrides };
}
function addExisting(db: BackendDatabase, id: string, name: string, storageKey: string) {
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    db.applyCanvasProjectOperations(canvas.shared_asset_canvas_id, undefined, [{ type: "add_node", id, nodeType: "character",
        title: name, position: { x: 100, y: 100 }, width: 340, height: 360,
        metadata: { productionAssetId: `AC-${id}`, characterName: name, characterImages: [{ storageKey, url: `/media/${storageKey}` }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
}
function nodeOf(db: BackendDatabase, id: string) {
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    return (db.getCanvasProject(canvas.shared_asset_canvas_id)!.nodes as any[]).find(n => n.id === id);
}

test("默认（不传 matchByName）仍按稳定 sourceNodeId 导入，行为不变", () => {
    const { db } = fixture();
    const result = importWorkAssets(db, "target-drama", input());
    assert.equal(result.imported, 1);
    assert.equal(result.nodes[0].kind, "character");
});

test("matchByName=true 且目标有同名设定、replaceExisting=false：保护本季已有图，跳过不覆盖", () => {
    const { db } = fixture();
    addExisting(db, "target-existing", "崇良", "image:old");
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: false }));
    assert.equal(result.imported, 0);
    assert.ok(result.skipped.some(s => s.reason.includes("保留本季")));
    assert.equal(nodeOf(db, "target-existing").metadata.characterImages[0].storageKey, "image:old");
});

function explicit(db:BackendDatabase,targetNodeId="target-existing") {
    const preview=importWorkAssets(db,"target-drama",input({matchByName:true,previewOnly:true}));
    const candidate=preview.candidates[0], target=candidate.targets.find(t=>t.targetNodeId===targetNodeId)!;
    assert.ok(target.selectable,target.reason);
    return {...input().assets[0],replacement:{
        targetNodeId,sourceAssetId:candidate.sourceAssetId,targetAssetId:target.assetId,sourceIdentityRevision:candidate.sourceIdentityRevision,
        sourceRevision:candidate.sourceRevision,targetIdentityRevision:target.targetIdentityRevision,targetSourceRevision:target.targetSourceRevision,confirmed:true as const,
    }};
}
function canvasId(db:BackendDatabase){return db.db.prepare("SELECT shared_asset_canvas_id AS id FROM drama_projects WHERE folder_id='target-drama'").get()!.id as string;}

test("replaceExisting flag never authorizes identity replacement; explicit selected candidate preserves old look and primary", () => {
    const { db } = fixture();
    addExisting(db, "target-existing", "崇良", "image:old");
    const old=nodeOf(db,"target-existing");
    const refused=importWorkAssets(db,"target-drama",input({matchByName:true,replaceExisting:true}));
    assert.equal(refused.imported,0);assert.equal(refused.candidates[0].targets[0].selectable,true);
    assert.deepEqual(nodeOf(db,"target-existing"),old);
    const asset=explicit(db);
    const revision=(db.getCanvasProject(canvasId(db))!).revision;
    const result=importWorkAssets(db,"target-drama",input({assets:[asset]}));
    assert.equal(result.imported,1,JSON.stringify(result.skipped));
    assert.equal(result.replaced,1);
    const current=nodeOf(db,"target-existing").metadata, images=current.characterImages;
    assert.equal(images[current.characterPrimaryIndex].storageKey,"image:src");
    assert.deepEqual(images[0],old.metadata.characterImages[0]);
    assert.equal(current.productionAssetId,old.metadata.productionAssetId);
    const versions=db.db.prepare("SELECT * FROM drama_asset_versions WHERE drama_id=? AND storage_key=?").all("target-drama","image:old");
    assert.equal(versions.length,1);
    assert.equal(versions[0].asset_id,asset.replacement.targetAssetId);
    assert.equal(versions[0].source_node_id,asset.replacement.targetNodeId);
    assert.equal(versions[0].source_version,revision);
    assert.deepEqual(JSON.parse(versions[0].snapshot_json).metadata.characterImages,old.metadata.characterImages);
    const replay=importWorkAssets(db,"target-drama",input({assets:[asset]}));
    assert.equal(replay.imported,0);assert.match(replay.skipped[0].reason,/幂等/);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()!.n,1);
});

test("preview creates no nodes or receipts, explicit independent import can retain a same-name identity",()=>{
    const {db}=fixture();addExisting(db,"target-existing","崇良","image:old");
    const before=db.getCanvasProject(canvasId(db))!;
    const preview=importWorkAssets(db,"target-drama",input({matchByName:true,previewOnly:true}));
    assert.equal(preview.imported,0);assert.deepEqual(db.getCanvasProject(canvasId(db)),before);
    const done=importWorkAssets(db,"target-drama",input({matchByName:true,assets:[{...input().assets[0],independent:true}]}));
    assert.equal(done.imported,1);
    const newNode=nodeOf(db,done.nodes[0].nodeId);
    assert.notEqual(newNode.metadata.productionAssetId,"AC-SRC");
    assert.notEqual(newNode.metadata.productionAssetId,nodeOf(db,"target-existing").metadata.productionAssetId);
    assert.equal(nodeOf(db,"target-existing").metadata.characterImages[0].storageKey,"image:old");
});

test("wrong source/target tuples and stale selected target reject atomically; unrelated canvas drag is not a conflict",()=>{
    const {db}=fixture();addExisting(db,"target-existing","崇良","image:old");addExisting(db,"other","崇良","image:old");
    const a=explicit(db), project=canvasId(db);
    for(const replacement of [{...a.replacement,targetAssetId:"forged"}, {...a.replacement,sourceAssetId:"forged"}]){
        const result=importWorkAssets(db,"target-drama",input({assets:[{...a,replacement}]}));assert.equal(result.imported,0);
    }
    db.applyCanvasProjectOperations(project,undefined,[{type:"update_node",id:"target-existing",metadata:{characterDescription:"changed"}}],{runtimeWrite:true});
    const stale=importWorkAssets(db,"target-drama",input({assets:[a]}));assert.equal(stale.imported,0);assert.match(stale.skipped[0].reason,/已变化/);
    const selected=explicit(db);
    db.applyCanvasProjectOperations(project,undefined,[{type:"update_node",id:"other",metadata:{characterDescription:"unrelated edit"}}],{runtimeWrite:true});
    assert.equal(importWorkAssets(db,"target-drama",input({assets:[selected]})).imported,1);
    assert.equal(nodeOf(db,"other").metadata.characterImages[0].storageKey,"image:old");
    const forged=importWorkAssets(db,"target-drama",input({assets:[{...input().assets[0],storageKeys:["image:old"]}]}));
    assert.equal(forged.imported,0);assert.match(forged.skipped[0].reason,/不属于该来源/);
});

test("old archive missing or failed insert rolls back replacement, all looks and command receipt",()=>{
    const {db,dir}=fixture();registerImage(db,dir,"image:look",Buffer.from("look"));
    addExisting(db,"target-existing","崇良","image:old");
    const project=canvasId(db);
    db.applyCanvasProjectOperations(project,undefined,[{type:"update_node",id:"target-existing",metadata:{
        characterImages:[{id:"old-id",storageKey:"image:old",outfit:"旧形态"},{id:"look-id",storageKey:"image:look",outfit:"第二造型"}],characterPrimaryIndex:1,
    }}],{runtimeWrite:true});
    const selected=explicit(db), before=db.getCanvasProject(project)!;
    db.db.exec("CREATE TRIGGER test_fail_archive BEFORE INSERT ON drama_asset_versions WHEN NEW.storage_key='image:look' BEGIN SELECT RAISE(ABORT,'test archive failure'); END");
    const attempt=importWorkAssets(db,"target-drama",input({assets:[selected]}));
    assert.equal(attempt.imported,0);assert.match(attempt.skipped[0].reason,/test archive failure/);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()!.n,0);
    assert.deepEqual(db.getCanvasProject(project),before);
    db.db.exec("DROP TRIGGER test_fail_archive");
    fs.unlinkSync(db.getMediaFile("image:look")!.filePath);
    const missing=importWorkAssets(db,"target-drama",input({assets:[selected]}));assert.equal(missing.imported,0);
    assert.deepEqual(db.getCanvasProject(project),before);
    registerImage(db,dir,"image:look",Buffer.from("look"));
    const done=importWorkAssets(db,"target-drama",input({assets:[selected]}));assert.equal(done.imported,1,JSON.stringify(done.skipped));
    const images=nodeOf(db,"target-existing").metadata.characterImages;
    assert.deepEqual(images.slice(0,2),before.nodes.find((n:any)=>n.id==="target-existing").metadata.characterImages);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()!.n,2);
});

test("matchByName 同名不唯一：拒绝合并，不覆盖任何目标", () => {
    const { db } = fixture();
    addExisting(db, "target-a", "崇良", "image:old");
    addExisting(db, "target-b", "崇良", "image:old");
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: true }));
    assert.equal(result.imported, 0);
    assert.ok(result.skipped.some(s => s.reason.includes("不唯一")));
});

test("matchByName 同名已关联另一来源：拒绝合并", () => {
    const { db } = fixture();
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    db.applyCanvasProjectOperations(canvas.shared_asset_canvas_id, undefined, [{ type: "add_node", id: "target-existing", nodeType: "character",
        title: "崇良", position: { x: 100, y: 100 }, width: 340, height: 360,
        metadata: { productionAssetId: "AC-E", characterName: "崇良", characterImages: [{ storageKey: "image:old" }], importedFrom: { dramaId: "other-drama", nodeId: "other-node" } } }], { runtimeWrite: true });
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: true }));
    assert.equal(result.imported, 0);
    assert.equal(result.candidates[0].targets[0].selectable,false); assert.match(result.candidates[0].targets[0].reason!,/另一来源/);
});

test("HTTP candidate preview and explicit chosen identity write through the production route", async t=>{
    const {db,dir}=fixture();addExisting(db,"target-existing","崇良","image:old");
    const service=new EpisodeProductionService(db,new BackendEventBus(),dir,false,()=>{});
    const app=express();app.use(express.json());registerDramaProductionRoutes(app,service);
    app.get("/plugins/mcp", (_req,res)=>res.json({declarations:[]}));
    app.post("/mcp/observability/events", (_req,res)=>res.json({ok:true}));
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const base=`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
    const routes=registerBackendMcpHttpRoutes(app,{url:base,token:"fixture",port:0,origins:[]});
    const client=new Client({name:"asset-import",version:"1"});
    await client.connect(new StreamableHTTPClientTransport(new URL(base+"/mcp")));
    t.after(async()=>{await client.close();await routes.closeAll();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));db.close();});
    const url=base+"/drama/projects/target-drama/import-work-assets";
    const post=(payload:unknown)=>fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
    const before=db.getCanvasProject(canvasId(db));
    const previewRes=await post(input({previewOnly:true,matchByName:true}));
    assert.equal(previewRes.status,200);const data=await previewRes.json();
    assert.equal(data.candidates[0].targets[0].targetNodeId,"target-existing");
    assert.deepEqual(db.getCanvasProject(canvasId(db)),before);
    const mcpPreview=await client.callTool({name:"drama_import_work_assets",arguments:{dramaId:"target-drama",...input({matchByName:true})}});
    assert.notEqual(mcpPreview.isError,true,JSON.stringify(mcpPreview.content));
    const preview=JSON.parse(String((mcpPreview.content as any[])[0].text));
    assert.deepEqual(preview.candidates,data.candidates);
    assert.deepEqual(db.getCanvasProject(canvasId(db)),before);
    const old=await post(input({replaceExisting:true,matchByName:true}));assert.equal((await old.json()).imported,0);
    const chosen=await client.callTool({name:"drama_import_work_assets",arguments:{dramaId:"target-drama",...input({assets:[explicit(db)]}),previewOnly:false}});
    assert.notEqual(chosen.isError,true,JSON.stringify(chosen.content));
    const result=JSON.parse(String((chosen.content as any[])[0].text));
    assert.equal(result.imported,1,JSON.stringify(result.skipped));
    const md=nodeOf(db,"target-existing").metadata;
    assert.equal(md.characterImages[md.characterPrimaryIndex].storageKey,"image:src");
});

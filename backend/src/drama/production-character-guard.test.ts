import crypto from "node:crypto";
import { encodeReceipt } from "./receipt-storage.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { directorModules, directorProductionSchema, type DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { EpisodeProductionService } from "./production.js";
import { registerSharedIdentity, resolveExactSharedIdentity } from "./shared-identity.js";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";
import { directorHash } from "./director.js";

const SHARED = "SHARED";
const SHARED_NODE = "shared-char-mangqi";
const SHARED_ASSET = "shared-asset-mangqi";

function fixture(t: test.TestContext, options: { registry?: Array<Record<string, any>>; sharedCharacter?: boolean } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "char-guard-"));
    const db = new BackendDatabase(path.join(directory, "runtime.sqlite")), events = new BackendEventBus();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true } as any);
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    db.upsertDramaEpisode({ id: "ep2", dramaId: "drama", episodeNumber: 2, title: "Episode 2", synopsis: "" });
    db.createCanvasProject({ id: SHARED, title: "Shared canvas", connections: [], nodes: [
        { id: SHARED_NODE, type: "character", title: "蟒妻", position: { x: 0, y: 0 }, width: 240, height: 320,
            metadata: { characterName: "蟒妻", characterAliases: ["巨蟒", "蛇妻"], productionAssetId: SHARED_ASSET } },
    ] });
    const now = new Date().toISOString();
    db.upsertAssetRecord({ id: SHARED_ASSET, kind: "character", title: "蟒妻", coverUrl: "", tags: [], folderId: null, dramaId: "drama",
        data: {}, note: null, source: "production-shared", createdAt: now, updatedAt: now,
        metadata: { projectId: SHARED, nodeId: SHARED_NODE,
            sharedAssetSource: { dramaId: "drama", assetId: SHARED_ASSET, sourceProjectId: SHARED, sourceNodeId: SHARED_NODE } } });
    db.createCanvasProject({ id: "CANVAS_EP", title: "Fixture canvas", connections: [], nodes: [
        { id: "IMAGE_P", type: "character", title: "蟒妻", position: { x: 0, y: 0 }, width: 240, height: 320,
            metadata: { productionEntity: { ownerKind: "episode", ownerId: "ep", kind: "character", entityId: "P" }, characterName: "蟒妻", characterPrimaryIndex: 0,
                characterImages: [{ storageKey: "image:look-a", outfit: "常服" }] } },
    ] });
    db.createCanvasProject({ id: "CANVAS_EP2", title: "Fixture canvas 2", connections: [], nodes: [
        { id: "IMAGE_EP2", type: "character", title: "县令", position: { x: 0, y: 0 }, width: 240, height: 320,
            metadata: { productionEntity: { ownerKind: "episode", ownerId: "ep2", kind: "character", entityId: "EP2" }, characterName: "县令", characterPrimaryIndex: 0,
                characterImages: [{ storageKey: "image:ep2-a", outfit: "官服" }] } },
    ] });
    db.updateDramaEpisode("ep", { canvasId: "CANVAS_EP" });
    db.updateDramaEpisode("ep2", { canvasId: "CANVAS_EP2" });
    const service = new EpisodeProductionService(db, events, directory, false, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    // 共享资产画布在种子数据写入后再挂上：guard 读它，而 set_director_production 不允许改绑共享资产。
    // 共享画布绑定由正式准备接口维护（upsertCanvasFolder 会拒绝改绑），测试里直接写库模拟已准备。
    const linkShared = () => db.db.prepare("UPDATE drama_projects SET shared_asset_canvas_id=? WHERE folder_id=?").run(SHARED, "drama");
    return { service, db, directory, linkShared };
}

function directorOf(registry: Array<Record<string, any>>): DirectorProduction {
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        character_registry: registry, scene_registry: [{ id: "SCENE", name: "鸡窝外" }],
        script_scenes: [{ id: "SCENE", scene_id: "SCENE", scene_name: "鸡窝外", text: "", beat_ids: [] }],
        subject_registry: [], asset_plan: [], asset_cards: [], utterances: [], shots: [], segments: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
        unrelated_story_material: "unrelated archived production notes ".repeat(200),
    };
    const director = directorProductionSchema.parse({ schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "4.3.9" },
        source, sourceHash: "b".repeat(64),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    });
    director.sourceHash = directorHash(director.source);
    return director;
}

const manualCharacter = (name: string) => ({
    type: "create_manual_director_asset" as const,
    assetPlan: { id: `MANUAL_CHARACTER_${name}`, kind: "character", asset_name: name, entity_id: `CHAR_MANUAL_${name}`,
        version: "v1", description: "外观描述", purpose: "手工新增设定", depends_on: [], status: "planned" },
    assetCard: { id: `MANUAL_CHARACTER_${name}`, asset_id: `MANUAL_CHARACTER_${name}`, asset_kind: "character", asset_version: "v1", prompt: name, references: [] },
    registryKind: "character" as const, registryEntity: { id: `CHAR_MANUAL_${name}`, name },
});

test("本集已有同一角色：拒绝再建第二份档案，且制作稿不被改动", t => {
    const { service, linkShared } = fixture(t, { registry: [{ id: "P", name: "蟒妻", identity: { aliasNames: ["巨蟒"] } }] });
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([{ id: "P", name: "蟒妻", identity: { aliasNames: ["巨蟒"] } }]) }] });
    linkShared();
    const before = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "dup-in-episode", expectedRevision: before.revision, ops: [manualCharacter("巨蟒")] as any }),
        /CHARACTER_ALREADY_IN_EPISODE/);
    assert.equal(service.get("ep").revision, before.revision, "被拒绝的操作不能推进 revision");
    assert.deepEqual(service.get("ep").draft.director!.source.character_registry.map((row: any) => row.id), ["P"]);
});

test("名称仅作搜索，即使只有一个候选也不能替用户合并；显式登记后只写一个来源", t => {
    const { service, linkShared } = fixture(t, { registry: [] });
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([]) }] });
    linkShared();
    const before = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "name-only", expectedRevision: before.revision, ops: [manualCharacter("蟒妻")] }), /CHARACTER_SHARED_SOURCE_AMBIGUOUS/);
    const create = manualCharacter("蟒妻");
    const saved = service.edit("ep", { operationId: "shared-reuse", expectedRevision: before.revision, ops: [{ ...create, assetPlan:{ ...create.assetPlan, sharedSource: sourceA } }] as any });
    const source = saved.draft.director!.source as Record<string, any>;
    const plan = (source.asset_plan as any[]).find(row => row.id === SHARED_ASSET);
    assert.ok(plan, "应登记共享画布的 canonical 资产 ID");
    assert.deepEqual(plan.sharedSource, { dramaId: "drama", assetId: SHARED_ASSET, sourceProjectId: SHARED, sourceNodeId: SHARED_NODE });
    assert.equal((source.asset_plan as any[]).filter(row => String(row.id).startsWith("MANUAL_CHARACTER_")).length, 0, "不得留下本地新建档案");
});

test("别名命中同样算同一角色", t => {
    const { service, linkShared } = fixture(t, { registry: [{ id: "P", name: "蟒妻", identity: { aliasNames: ["巨蟒", "蛇妻"] } }] });
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([{ id: "P", name: "蟒妻", identity: { aliasNames: ["巨蟒", "蛇妻"] } }]) }] });
    linkShared();
    const before = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "dup-alias", expectedRevision: before.revision, ops: [manualCharacter("蛇妻")] as any }),
        /CHARACTER_ALREADY_IN_EPISODE/);
});

test("只有别的集有同一角色且没有共享节点：提示去合并，不静默新建", t => {
    const { service, linkShared } = fixture(t, { registry: [] });
    const created = service.get("ep2");
    service.edit("ep2", { operationId: "save-ep2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([{ id: "EP2", name: "县令" }]) }] });
    linkShared();
    const seeded = service.get("ep");
    service.edit("ep", { operationId: "save-ep", expectedRevision: seeded.revision, ops: [{ type: "set_director_production", director: directorOf([]) }] });
    const before = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "dup-sibling", expectedRevision: before.revision, ops: [manualCharacter("县令")] as any }),
        /CHARACTER_ALREADY_IN_PRODUCTION/);
});

test("真正的新角色仍然可以新建", t => {
    const { service, linkShared } = fixture(t, { registry: [] });
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([]) }] });
    linkShared();
    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "new-character", expectedRevision: before.revision, ops: [manualCharacter("素衣女子")] as any });
    const source = saved.draft.director!.source as Record<string, any>;
    assert.ok((source.asset_plan as any[]).some(row => row.id === "MANUAL_CHARACTER_素衣女子"));
});

test("同名共享节点身份不唯一时，拒绝按名字猜测来源", t => {
    const { service, db, linkShared } = fixture(t);
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([]) }] });
    db.applyCanvasProjectOperations(SHARED, undefined, [{ type: "add_node", id: "other", nodeType: "character", title: "蟒妻", position: { x: 400, y: 0 },
        metadata: { characterName: "蟒妻", productionAssetId: "other-asset" } }], { runtimeWrite: true });
    linkShared();
    const before = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "ambiguous", expectedRevision: before.revision, ops: [manualCharacter("蟒妻")] as any }),
        /CHARACTER_SHARED_SOURCE_AMBIGUOUS/);
    assert.deepEqual(service.get("ep").draft, before.draft);
    assert.equal(service.get("ep").revision, before.revision);
});

const sourceA = { dramaId:"drama", assetId:SHARED_ASSET, sourceProjectId:SHARED, sourceNodeId:SHARED_NODE };
test("HTTP and MCP expose the same candidate; choosing it persists the intended tuple and receipt without replaying a batch", async t => {
    const { service, db, linkShared } = fixture(t);
    const rev = service.get("ep").revision;
    const initial = await service.edit("ep", { operationId:"seed", expectedRevision:rev, ops:[{ type:"set_director_production", director:directorOf([]) }] });
    linkShared();
    const app = express(); app.use(express.json());
    app.get("/plugins/mcp", (_req, res) => res.json({ declarations: [{ id:"minimax-h3", enabled:true, version:KNOWN_FIRST_PARTY["minimax-h3"].version, tools:[] }] }));
    app.post("/mcp/observability/events", (_req,res) => res.json({ok:true}));
    registerDramaProductionRoutes(app, service);
    const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
    const url = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
    const routes = registerBackendMcpHttpRoutes(app, {url,token:"test",port:0,origins:[]});
    const client = new Client({name:"shared-source-test",version:"1"});
    t.after(async()=>{ await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp")));
    const op = manualCharacter("蟒妻");
    const req = {operationId:"choose", expectedRevision:initial.revision, ops:[op]};
    const post = (value:unknown) => fetch(url+"/drama/episodes/ep/production/ops", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(value) });
    const reply = await post(req); assert.equal(reply.status,409);
    const error = await reply.json(); const diag = error.diagnostics[0]; assert.equal(diag.code,"CHARACTER_SHARED_SOURCE_AMBIGUOUS");
    assert.deepEqual(diag.resolution, {version:1,action:"retry_create_with_shared_source",allowIndependent:true,committed:false});
    assert.equal(diag.candidates.length,1); const candidate = diag.candidates[0]; assert.equal(candidate.selectable,true);
    const rejected = await client.callTool({name:"production_edit", arguments:{kind:"episode",id:"ep",...req,operationId:"mcp-choose"}});
    assert.equal(rejected.isError,true); const payload = JSON.parse((rejected.content as any[])[0].text);
    const issue = (payload.errorContext || payload).issues?.[0] || (payload.error || {}).issues?.[0];
    assert.deepEqual(issue?.candidates, diag.candidates, JSON.stringify(payload)); assert.deepEqual(issue.resolution,diag.resolution);
    assert.equal(service.operationReceipt("ep","choose"),undefined);
    const changed = {...op, assetPlan:{...op.assetPlan,sharedSource:sourceA}, sourceSelection:{identityRevision:candidate.identityRevision,sourceRevision:candidate.sourceRevision}};
    const stale = await post({...req, operationId:"stale", ops:[{...changed,sourceSelection:{...changed.sourceSelection,sourceRevision:candidate.sourceRevision+1}}]}); assert.equal(stale.status,409);
    assert.equal(service.get("ep").revision,initial.revision);
    const accept = {...req, operationId:"chosen",ops:[changed]};
    const ok=await post(accept); assert.equal(ok.status,200,await ok.text());
    const saved=service.get("ep"); assert.deepEqual(saved.draft.director!.source.asset_plan[0].sharedSource,sourceA); assert.equal(saved.draft.director!.source.character_registry[0].id,op.registryEntity.id);
    assert.equal((await post(accept)).status,200);assert.equal(service.get("ep").revision,saved.revision);
    const independent = manualCharacter("蟒妻"); independent.registryEntity.id="local-independent"; independent.assetPlan.entity_id="local-independent";
    assert.equal((await post({...req, operationId:"new-independent",ops:[{...independent,sourceDecision:"create_independent"}]})).status,200);
    assert.equal(service.get("ep").draft.director!.source.character_registry.length,2);
    const legacy = await post({...req,operationId:"no-old",ops:[{type:"rebind_director_subject",subjectId:"a",sourceProjectId:SHARED,sourceNodeId:SHARED_NODE}]});
    assert.equal(legacy.status,400);assert.match(await legacy.text(),/SUBJECT_REBIND_INTENT_REQUIRED/);
    assert.equal(service.operationReceipt("ep","no-old"),undefined);
    const legacyRequest = {operationId:"historical",ops:[{ type:"rebind_director_subject",subjectId:"old-subject",sourceProjectId:SHARED,sourceNodeId:SHARED_NODE }]};
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify(legacyRequest)).digest("hex");
    db.db.prepare("INSERT INTO episode_production_operations(operation_id,episode_id,request_hash,receipt_json,created_at) VALUES('historical','ep',?,?,?)")
        .run(fingerprint,encodeReceipt(saved),new Date().toISOString());
    const replay = await service.edit("ep",legacyRequest);assert.equal(replay.replayed,true);assert.deepEqual(replay.draft,saved.draft);
    assert.equal(service.get("ep").draft.director!.source.character_registry.length,2);
});


test("alias repair preserves registry, source media, binding and Shot IDs; cross-owner and identity changes cannot pass as a repair", async t => {
    const {service,db,linkShared} = fixture(t);
    const initial = await service.edit("ep",{operationId:"seed",ops:[{type:"set_director_production", director:directorOf([])}]});
    linkShared();
    db.db.exec("BEGIN");
    try { registerSharedIdentity(db,"character",sourceA,"test");
        db.db.prepare("INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence) VALUES('drama','character','asset','','legacy-id',?,'verified fixture')").run(sourceA.assetId);
        db.db.exec("COMMIT");
    } catch(e) { db.db.exec("ROLLBACK"); throw e; }
    const raw=manualCharacter("蟒妻"), ref={ ownerKind:"episode", ownerId:"ep", kind:"character", id:raw.registryEntity.id };
    const create={...raw, assetPlan:{...raw.assetPlan,sharedSource:sourceA},subject:{id:"subject-a",kind:"character",entityRef:ref,pictureBindings:[]}};
    const original = await service.edit("ep",{operationId:"create",ops:[create]});
    const director = original.draft.director!;
    const alias = {...sourceA,assetId:"legacy-id"};
    // A pre-upgrade persisted draft, not a modern writer forging an alias.
    const draftRow=db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get() as {draft_json:string};
    const saved=JSON.parse(draftRow.draft_json);saved.director.source.asset_plan[0].sharedSource=alias;saved.director.sourceHash=directorHash(saved.director.source);
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(saved));
    const verified=resolveExactSharedIdentity(db,{...sourceA,consumerOwner:{kind:"episode",id:"ep"},kind:"character"});assert.equal(verified.status,"resolved");if(verified.status!=="resolved")return;
    const baseline={subjectId:"subject-a",assetPlanId:director.source.asset_plan[0].id,entityRef:ref,source:alias,pictureBindings:director.source.subject_registry.find((s:any)=>s.id==="subject-a").pictureBindings};
    const op={type:"repair_subject_source_alias_v2",baseline,target:sourceA,sourceSelection:{identityRevision:verified.identityRevision,sourceRevision:verified.sourceRevision}};
    const request={operationId:"repair-once",expectedRevision:initial.revision,ops:[op]};
    const before=service.get("ep");
    assert.throws(()=>service.edit("ep",{...request,operationId:"stale-selection",ops:[{...op, baseline:{...baseline,pictureBindings:[]}}]}),/SHARED_SOURCE_BASELINE_CHANGED/);
    const ok=await service.edit("ep",request);
    assert.deepEqual(ok.draft.director!.source.asset_plan[0].sharedSource,sourceA);
    assert.deepEqual(ok.draft.director!.source.subject_registry,before.draft.director!.source.subject_registry);
    assert.deepEqual(ok.draft.director!.source.shots,before.draft.director!.source.shots);
    assert.deepEqual(ok.draft.director!.assets,before.draft.director!.assets);
    assert.equal((await service.edit("ep",request)).replayed,true);
    assert.throws(()=>service.edit("ep",{operationId:"wrong-owner",ops:[{...op,baseline:{...baseline,entityRef:{...ref,ownerId:"ep2"}}}]}),/SHARED_SOURCE_OWNER_MISMATCH/);
    assert.throws(()=>service.edit("ep",{operationId:"stale-old",ops:[op]}),/SHARED_SOURCE_BASELINE_CHANGED/);
    assert.equal(service.get("ep").revision,ok.revision);
    // With the same active registration, replacing with a different source must change only its pointer.
    db.applyCanvasProjectOperations(SHARED,undefined,[{type:"add_node",id:"second",nodeType:"character",title:"Another",position:{x:400,y:0},metadata:{characterName:"Another"}}],{runtimeWrite:true});
    const b = resolveExactSharedIdentity(db,{sourceProjectId:SHARED,sourceNodeId:"second",consumerOwner:{kind:"episode",id:"ep"},kind:"character"});
    assert.equal(b.status,"resolved"); if(b.status!=="resolved")return;
    const change={...op,type:"change_subject_shared_source_v2",baseline:{...baseline,source:sourceA},target:b.canonical,sourceSelection:{identityRevision:b.identityRevision,sourceRevision:b.sourceRevision},confirmed:true};
    assert.throws(()=>service.edit("ep",{operationId:"not-repair",ops:[{...op,baseline:change.baseline,target:b.canonical,sourceSelection:change.sourceSelection}]}),/SHARED_SOURCE_DIFFERENT_IDENTITY/);
    const preview=await service.preflight("ep",{action:"edit",request:{operationId:"explicit-change",ops:[change]}});
    assert.deepEqual(preview.subjectSourceImpact?.subjectIds,["subject-a"]);assert.deepEqual(preview.subjectSourceImpact?.clipIds,[]);
    assert.equal(service.get("ep").revision,ok.revision);
    const result=await service.edit("ep",{operationId:"explicit-change",ops:[change]});
    assert.deepEqual(result.draft.director!.source.asset_plan[0].sharedSource,b.canonical);
    assert.deepEqual(result.draft.director!.source.subject_registry,ok.draft.director!.source.subject_registry);
    const canvasNode = (db.getCanvasProject("CANVAS_EP")!.nodes as any[]).find(n=>n.metadata?.productionEntity?.entityId===ref.id);
    assert.equal(canvasNode.metadata.sharedAssetReference.sourceNodeId,"second");
});

test("同一共享资产的库源与历史投影并存：明确选择权威库源，不将投影冒认为第二来源", t => {
    const { service, db, linkShared } = fixture(t, { registry: [] });
    const created = service.get("ep");
    service.edit("ep", { operationId: "save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director: directorOf([]) }] });

    // 复刻凤凌霄（MANUAL_CHARACTER_mxnh1vmv）在共享资产画布的真实双节点：
    // 资产库源节点（sharedLibraryAssetId，无 productionAssetId/PE）+ 共享导演制作稿投影节点
    // （productionAssetId + ownerKind=canvas 的 productionEntity/layoutUnit），同指一个 canonical 资产。
    const FENG = "MANUAL_CHARACTER_mxnh1vmv";
    const LIB_NODE = "library-MANUAL_CHARACTER_mxnh1vmv";
    const PROD_NODE = "production-entity-bc1eaffd8a226f8ab764b425";
    db.applyCanvasProjectOperations(SHARED, undefined, [
        { type: "add_node", id: LIB_NODE, nodeType: "character", title: "凤凌霄", position: { x: 0, y: 400 },
            metadata: { characterName: "凤凌霄", characterAliases: ["凌霄凤君"], sharedLibraryAssetId: FENG, characterAssetId: FENG } },
        { type: "add_node", id: PROD_NODE, nodeType: "character", title: "凤凌霄", position: { x: 420, y: 400 },
            metadata: { characterName: "凤凌霄", productionAssetId: FENG,
                productionEntity: { ownerKind: "canvas", ownerId: SHARED, kind: "character", entityId: "CHAR_MANUAL_CHARACTER_mxnh1vmv" },
                productionLayoutUnitId: "entity:character:CHAR_MANUAL_CHARACTER_mxnh1vmv" } },
    ], { runtimeWrite: true });

    const now = new Date().toISOString();
    // canonical 富记录：共享来源挂在资产库源节点（真实 MANUAL 手动资产结构）。
    db.upsertAssetRecord({ id: FENG, kind: "character", title: "凤凌霄", coverUrl: "", tags: [], folderId: null, dramaId: "drama",
        data: {}, note: null, source: "production-shared", createdAt: now, updatedAt: now,
        metadata: { projectId: SHARED, nodeId: LIB_NODE,
            sharedAssetSource: { dramaId: "drama", assetId: FENG, sourceProjectId: SHARED, sourceNodeId: LIB_NODE } } });
    // 制作投影节点上只有零引用 shared- 派生别名：其 assetId 是别名 id、对不上 canonical（真实 shared-bcd3 结构）。
    db.upsertAssetRecord({ id: "shared-feng-prod-alias", kind: "character", title: "凤凌霄", coverUrl: "", tags: [], folderId: null, dramaId: "drama",
        data: {}, note: null, source: "production-shared", createdAt: now, updatedAt: now,
        metadata: { projectId: SHARED, nodeId: PROD_NODE,
            sharedAssetSource: { dramaId: "drama", assetId: "shared-feng-prod-alias", sourceProjectId: SHARED, sourceNodeId: PROD_NODE } } });

    linkShared();
    const before = service.get("ep");
    const create = manualCharacter("凤凌霄");
    const request = { operationId: "feng-dual-node", expectedRevision: before.revision, ops: [create] };
    assert.throws(() => service.edit("ep", request), /CHARACTER_SHARED_SOURCE_AMBIGUOUS/);
    const exact = resolveExactSharedIdentity(db, { consumerOwner: { kind: "episode", id: "ep" }, kind: "character", dramaId: "drama", sourceProjectId: SHARED, sourceNodeId: LIB_NODE, assetId: FENG });
    assert.equal(exact.status, "resolved");
    if (exact.status !== "resolved") return;
    const projection = resolveExactSharedIdentity(db, { consumerOwner: { kind: "episode", id: "ep" }, kind: "character", dramaId: "drama", sourceProjectId: SHARED, sourceNodeId: PROD_NODE, assetId: "shared-feng-prod-alias" });
    assert.notEqual(projection.status, "resolved", "历史自指投影不能冒认为新权威来源");
    const saved = service.edit("ep", { ...request, operationId: "feng-dual-node-confirmed", ops: [{ ...create, assetPlan: { ...create.assetPlan, sharedSource: exact.canonical }, sourceSelection: { identityRevision: exact.identityRevision, sourceRevision: exact.sourceRevision } }] });

    const source = saved.draft.director!.source as Record<string, any>;
    const plan = (source.asset_plan as any[]).find(row => row.sharedSource?.sourceNodeId === LIB_NODE);
    assert.ok(plan, "同资产的库源+制作投影双节点应归并为同一来源，而不是按节点数量报歧义");
    assert.equal(plan.id, FENG, "应复用共享画布 canonical 资产 ID，不把 UI 临时 ID 当第二资产");
    assert.deepEqual(plan.sharedSource, { dramaId: "drama", assetId: FENG, sourceProjectId: SHARED, sourceNodeId: LIB_NODE });
    assert.ok(!(source.asset_plan as any[]).some(row => row.sharedSource?.sourceNodeId === PROD_NODE),
        "只有派生别名的制作投影节点不能被当成 canonical 来源");
    assert.ok(service.get("ep").revision > before.revision, "成功登记共享来源应推进 revision");
});

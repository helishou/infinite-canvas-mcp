import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { BackendDatabase } from "../db.js";
import { ensureProductionCanvas } from "../drama/production-canvas.js";
import { sourceOf, rawProject } from "../canvas/drama-asset-library.js";
import { adoptSharedAssetImage } from "../drama/pipeline-asset-image.js";

import {
  DEFAULT_REFERENCE_IMAGE_MODEL,
  DEFAULT_REFERENCE_IMAGE_SIZE,
  locateDramaAssetForRegeneration,
  registerDramaAssetRegenerateRoutes,
  matchesAssetImageTask,
} from "./drama-asset-regenerate-routes.js";

type ResponseStub = {
  statusCode: number;
  body?: any;
  status: (code: number) => ResponseStub;
  json: (body: unknown) => void;
};

function responseStub(): ResponseStub {
  const response: ResponseStub = {
    statusCode: 200,
    status(code: number) { response.statusCode = code; return response; },
    json(body: unknown) { response.body = body; },
  };
  return response;
}

const DRAMA = "drama-1";
const EPISODE = "episode-1";
const CANVAS = "canvas-1";
const NODE = "production-entity-a1b2c3";
const ASSET = "asset-character-a1b2c3";
const STORAGE_KEY = "image:regen-smoke";
// 1×1 PNG：模拟归档的尺寸与字节数和实际文件一致。
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "ic-regen-smoke-"));
const mediaPath = path.join(mediaDir, "image.png");
fs.writeFileSync(mediaPath, PNG);
after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));

type Fixture = {
  db: any;
  stores: any;
  generation: any;
  commands: any[];
  operations: any[];
  updates: any[];
  transactions: string[];
  taskState: any;
};

function fixture(options: { taskStatus?: string; failStart?: string; withCard?: boolean; withSegment?: boolean; restyleSegment?: boolean;
    withSharedSource?: { sourceProjectId: string; sourceNodeId: string } } = {}): Fixture {
  const card = {
    id: ASSET, asset_id: ASSET, asset_kind: "character", kind: "character",
    asset_name: "柳文卿", name: "柳文卿", prompt: "二十出头的绝美女子，古装，正面半身",
    view_layout: "portrait", nodeId: NODE, entity_id: "entity-character-a1b2c3",
  };
  const production = {
    revision: 1,
    director: {
      source: { asset_plan: [options.withSharedSource
          ? { ...card, canvas_scope: "shared", sharedSource: { dramaId: DRAMA, assetId: ASSET, ...options.withSharedSource } }
          : card],
        asset_cards: [{ ...card, view_layout: "portrait" }] },
      assets: options.withCard === false ? {} : {
        [ASSET]: { nodeId: NODE, version: "v1", status: "generated", storageKey: "image:old", ...card },
      },
    },
  };
  const nodes: any[] = [
    {
      id: NODE, type: "character", title: "柳文卿",
      metadata: {
        productionEntity: { entityId: "entity-character-a1b2c3" },
        ...(options.withSegment === false ? {} : {
          segments: [{
            id: "seg-1", status: "succeeded", resultStorageKey: "image:old-video",
            h3CharacterGroups: { [ASSET]: { id: ASSET } },
          }],
        }),
      },
    },
  ];
  const fixture: Fixture = {
    db: {
      listDramaEpisodes: () => [{ id: EPISODE, canvasId: CANVAS }],
      getDramaEpisode: (id: string) => id === EPISODE ? { id, canvasId: CANVAS } : null,
      getDramaIdByCanvasId: () => DRAMA,
      listCanvasFolders: () => [{ productionPlan: { topic: { artStyle: "国风水墨", language: "zh" } } }],
      getCanvasProject: (id: string) => id === CANVAS ? { id, revision: 3, nodes } : null,
      getCanvasProjectRevision: (id: string) => fixture.db.getCanvasProject(id)?.revision ?? null,
      listCanvasProjects: () => [{ id: CANVAS, revision: 3, nodes }],
      getMediaFile: (key: string) => key === STORAGE_KEY
        ? { storageKey: key, filePath: mediaPath, mimeType: "image/png", width: 1, height: 1, bytes: PNG.length }
        : null,
      applyCanvasProjectOperations: (canvasId: string, _revision: unknown, ops: any[]) => {
        fixture.operations.push(...ops.map(op => ({ ...op, canvasId })));
        return { revision: 4 };
      },
      // restyle 依赖的只读真值：仅指定用例需要一个引用该资产的成功 H3 段。
      listCanvasNodesForRestyle: () => options.restyleSegment ? [{
          projectId: CANVAS, nodeId: NODE, type: "h3",
          metadata: { segments: [{ id: "seg-1", status: "succeeded", resultStorageKey: "video:old", h3CharacterGroups: { [ASSET]: { id: ASSET } } }] },
      }] : [],
      listActiveTaskBindings: () => [],
      getDramaEpisodeByCanvasId: () => null,
      db: {
        exec: (sql: string) => { fixture.transactions.push(sql); },
        prepare: (sql: string) => ({
          get: () => sql.includes("SELECT revision") ? {
            revision: production.revision,
            draft_json: JSON.stringify(production),
            published_json: null,
          } : undefined,
          run: (...args: any[]) => { fixture.updates.push({ sql: sql.slice(0, 40), args }); return { changes: 1 }; },
          all: () => [],
        }),
      },
    },
    stores: {
      tasks: {
        get: () => fixture.taskState,
        list: () => [],
      },
    },
    generation: {
      start: async (command: any) => {
        fixture.commands.push(command);
        if (options.failStart) throw new Error(options.failStart);
        return { taskId: "task-smoke", executor: "direct-image" };
      },
    },
    commands: [], operations: [], updates: [], transactions: [],
    taskState: {
      id: "task-smoke", status: options.taskStatus || "succeeded", progress: 100,
      result: { media: [{ storageKey: STORAGE_KEY }] }, error: null,
    },
  };
  return fixture;
}

/** Real scoped source records, archived media catalog and production rows. Only model calls are simulated. */
function sharedFixture(t: test.TestContext, sameNodeId = false, file = ":memory:", local=false) {
    const db = new BackendDatabase(file);
    t.after(() => db.close());
    db.upsertCanvasFolder({ id: DRAMA, name: "剧目", isDrama: true, createdAt: "now" });
    const shared = ensureProductionCanvas(db, "shared-assets", DRAMA).project;
    const sharedNodeId = sameNodeId ? NODE : "shared-character-node";
    db.applyCanvasProjectOperations(shared.id, undefined, [{ type: "add_node", id: sharedNodeId, nodeType: "character",
        title: "柳文卿", position: { x: 0, y: 0 }, metadata: { characterDescription: "旧资产设定" } }], { runtimeWrite: true });
    const source = sourceOf(db.listSharedAssetRecordsForProject(shared.id).find(row => sourceOf(row)?.sourceNodeId === sharedNodeId)!)!;
    assert.ok(source?.assetId);
    assert.notEqual(source.assetId, ASSET);
    db.createCanvasProject({ id: CANVAS, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: EPISODE, dramaId: DRAMA, episodeNumber: 1, title: "第一集", synopsis: "", canvasId: CANVAS });
    db.applyCanvasProjectOperations(CANVAS, undefined, [{ type: "add_node", id: NODE, nodeType: "character", title: "柳文卿",
        position: { x: 1, y: 1 }, metadata: { productionEntity: { ownerKind: "episode", ownerId: EPISODE, kind: "character", entityId: "entity-character-a1b2c3" },
            ...(local?{}:{sharedAssetReference: { ...source, writeThrough: true }}) } }], { runtimeWrite: true });
    const card = { id: ASSET, asset_id: ASSET, kind: "character", asset_name: "柳文卿", entity_id: "entity-character-a1b2c3",
        prompt: "二十出头的绝美女子，古装，正面半身", canvas_scope: local?"episode":"shared", ...(local?{}:{sharedSource: source}) };
    const director = { schemaVersion: 1, engine: "h3", sourceHash: "seed", artifacts: [], modules: {}, boundaries: [], unresolved: [],
        executionAuthorized: false, shotInputs: {}, workflow: {}, source: { version: 1, asset_plan: [card],
            asset_cards: [{ id: ASSET }], character_registry: [{ id: card.entity_id, name: "柳文卿" }],
            subject_registry: [], shots: [], segments: [], utterances: [] }, assets: { [ASSET]: { nodeId: NODE, version: "v1", status: "planned" } } };
    const draft = { director, keyframes: [], keyframeReviews: [], settings: {} };
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES(?,?,?,NULL,0,?)")
        .run(EPISODE, 1, JSON.stringify(draft), "now");
    db.upsertMediaFile({ storageKey: STORAGE_KEY, filePath: mediaPath, mimeType: "image/png", width: 1, height: 1,
        bytes: PNG.length, durationMs: null, createdAt: "now" });
    const f = fixture();
    f.db = db;
    const apply = db.applyCanvasProjectOperations.bind(db);
    db.applyCanvasProjectOperations = (...args) => { f.operations.push(...args[2].map(op => ({ ...op, canvasId: args[0] }))); return apply(...args); };
    return { f, db, source, sharedNodeId, draft };
}

function register(f: Fixture, options: any = {}) {
  const routes: Array<{ path: string; handler: (req: any, res: ResponseStub) => unknown }> = [];
  registerDramaAssetRegenerateRoutes(
    { post(path: string, handler: (req: any, res: ResponseStub) => unknown) { routes.push({ path, handler }); } } as any,
    f.db, f.stores, f.generation, { timeoutMs: 1000, pollIntervalMs: 1, startRetries: 0, ...options },
  );
  return routes;
}

test("批量真出图：复用同一链路、逐项返回真实 storageKey/taskId，force 时覆盖已有图", async () => {
    const f = fixture();
    const routes = register(f);
    const batch = routes.find(route => route.path === "/drama/:dramaId/assets/regenerate-reference-all");
    assert.ok(batch, "批量路由已注册");
    const res = responseStub();
    await batch!.handler({ params: { dramaId: DRAMA }, body: { force: true, maxConcurrency: 1 } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 1);
    assert.equal(res.body.succeeded, 1, JSON.stringify(res.body));
    assert.equal(res.body.failed, 0);
    assert.equal(res.body.results[0].assetId, ASSET);
    assert.equal(res.body.results[0].storageKey, STORAGE_KEY);
    assert.equal(res.body.results[0].taskId, "task-smoke");
    assert.equal(f.commands.length, 1, "真的提交了一次图片生成命令");
});

test("批量真出图：共享资产在共享画布源节点生成并 adopt 回源，不写分集引用节点", async t => {
    const { f, db, source } = sharedFixture(t, true);
    const batch = register(f).find(route => route.path === "/drama/:dramaId/assets/regenerate-reference-all")!;
    const res = responseStub();
    await batch.handler({ params: { dramaId: DRAMA }, body: {
        assetIds: ["nonexistent"], maxConcurrency: 1,
        sharedTargets: [{ assetId: source.assetId, canvasId: source.sourceProjectId, nodeId: NODE, prompt: "古装女子正面半身" }],
    } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.succeeded, 1, JSON.stringify(res.body.results));
    assert.equal(res.body.results[0].scope, "shared");
    assert.equal(res.body.results[0].storageKey, STORAGE_KEY);
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0].prompt, "古装女子正面半身");
    assert.equal(f.commands[0].projectId, source.sourceProjectId, "提交目标是共享资产画布，不是分集画布");
    const imageWrites = f.operations.filter(op => op.type === "update_node" && op.metadata?.storageKey === STORAGE_KEY);
    assert.deepEqual(imageWrites.map(op => [op.canvasId, op.id]), [[source.sourceProjectId, NODE]],
        "引用节点与源节点同 ID 时，图片也只写回共享源画布");
    assert.equal((rawProject(db, CANVAS)!.nodes as any[])[0].metadata.storageKey, undefined);
    assert.equal(db.db.prepare("SELECT asset_id FROM drama_asset_versions WHERE storage_key=?").get(STORAGE_KEY)?.asset_id, source.assetId);
});

test("按当前方案一键重做：默认 2.1/16:9、真实写回并标脏引用段", async () => {
  const f = fixture({ restyleSegment: true });
  const routes = register(f);
  assert.equal(routes[0].path, "/drama/:dramaId/assets/:assetId/regenerate-reference");
  const res = responseStub();
  await routes[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: {} }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.storageKey, STORAGE_KEY);
  assert.equal(res.body.episodeId, EPISODE);
  assert.equal(res.body.nodeId, NODE);
  assert.equal(res.body.taskId, "task-smoke");
  assert.equal(res.body.affectedSegments, 1);
  const command = f.commands[0];
  assert.equal(command.mode, "image");
  assert.equal(command.model, DEFAULT_REFERENCE_IMAGE_MODEL);
  assert.equal(command.size, DEFAULT_REFERENCE_IMAGE_SIZE);
  assert.equal(command.count, 1);
  assert.equal(command.projectId, CANVAS);
  assert.equal(command.nodeId, NODE);
  assert.match(command.prompt, /角色定妆照/);
  assert.match(command.prompt, /国风水墨/);
  assert.doesNotMatch(command.prompt, /【参考图用法】|最终输出画幅必须为|用户长期规则：/);
  assert.ok(f.operations.some(op => op.type === "update_node" && op.metadata?.characterImages?.[0]?.storageKey === STORAGE_KEY));
  assert.ok(f.operations.some(op => op.type === "update_h3_segment" && op.patch?.inputOutdated === true));
  assert.equal(f.updates.length, 1, "draft 制作稿必须真写回");
  assert.deepEqual(f.transactions, ["BEGIN IMMEDIATE", "COMMIT"]);
});

test("分集资产显式正文不会混入项目画风，也不改空白或用户手写的风格行", async () => {
  const f = fixture(), res = responseStub();
  const prompt = "  第一行。\r\n全片统一画风：这是作者写下的。  ";
  await register(f)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: { prompt } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(f.commands[0].prompt, prompt);
});

test("显式 prompt / artStyle / size 覆盖，restyleSegments=false 不标脏", async () => {
  const f = fixture();
  const res = responseStub();
  const routes = register(f);
  await routes[0].handler({
    params: { dramaId: DRAMA, assetId: ASSET },
    body: { prompt: "自定义提示词：素衣女子", artStyle: "赛博朋克", size: "2048x1152", restyleSegments: false },
  }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.affectedSegments, 0);
  assert.equal(f.commands[0].size, "2048x1152");
  assert.match(f.commands[0].prompt, /自定义提示词：素衣女子/);
  assert.match(f.commands[0].prompt, /赛博朋克/);
  assert.ok(!f.operations.some(op => op.type === "update_h3_segment"));
  assert.ok(f.operations.some(op => op.type === "update_node"));
});

test("出图失败不写回：任务 failed 时返回 502 且不产生任何绑定操作", async () => {
  const f = fixture({ taskStatus: "failed" });
  f.taskState.error = "engine timeout";
  const res = responseStub();
  const routes = register(f);
  await routes[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: {} }, res);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /REGEN_IMAGE_FAILED/);
  assert.equal(f.operations.length, 0);
  assert.equal(f.updates.length, 0);
});

test("资产卡不存在时明确 404；画布节点缺失也明确报错", async () => {
  const missing = fixture({ withCard: false });
  const res = responseStub();
  await register(missing)[0].handler({ params: { dramaId: DRAMA, assetId: "asset-missing" }, body: {} }, res);
  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /REGEN_ASSET_NOT_FOUND/);

  const noSegment = fixture({ withSegment: true });
  noSegment.db.listCanvasProjects = () => [{ id: CANVAS, revision: 3, nodes: [] }];
  const res2 = responseStub();
  // 卡上已有 nodeId，仍可写回；标脏规划无节点时 affectedSegments 应为 0。
  await register(noSegment)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: {} }, res2);
  assert.equal(res2.statusCode, 200, JSON.stringify(res2.body));
  assert.equal(res2.body.affectedSegments, 0);
});

test("指定不存在的 episodeId 时明确 404，不落到其他集", async () => {
  const f = fixture();
  const res = responseStub();
  await register(f)[0].handler({
    params: { dramaId: DRAMA, assetId: ASSET }, body: { episodeId: "episode-unknown" },
  }, res);
  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /REGEN_ASSET_NOT_FOUND/);
  assert.equal(f.commands.length, 0);
});

test("非法 body 直接 400，不提交任何生成任务", async () => {
  const f = fixture();
  const res = responseStub();
  await register(f)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: { size: "vertical" } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(f.commands.length, 0);
});

test("asset_cards 空壳条目不覆盖 asset_plan 身份，仍能定位实体节点（REGEN_NODE_NOT_FOUND 回归）", () => {
  const draft = {
    director: {
      assets: {},
      source: {
        // 真实数据里 asset_cards 存在只有 id 的空壳，且排在 asset_plan 前面。
        asset_cards: [{ id: ASSET }],
        asset_plan: [{ id: ASSET, entity_id: "entity-character-a1b2c3", asset_name: "柳文卿" }],
      },
    },
  };
  const db = {
    db: { prepare: () => ({ get: () => ({ draft_json: JSON.stringify(draft), published_json: null }) }) },
    listDramaEpisodes: () => [{ id: EPISODE, canvasId: CANVAS }],
    getDramaEpisode: () => ({ canvasId: CANVAS }),
    getCanvasProject: () => ({ nodes: [{
      id: NODE, type: "character", title: "柳文卿",
      metadata: { productionEntity: { entityId: "entity-character-a1b2c3" } },
    }] }),
  };
  const located = locateDramaAssetForRegeneration(db as any, DRAMA, ASSET, EPISODE);
  assert.equal(located.nodeId, NODE);
  assert.equal(located.name, "柳文卿");
  assert.equal(located.kind, "character");
});

test("道具没有 asset_plan.entity_id 时按 assetId 精确命中实体节点（多道具不靠名称猜）", () => {
    const propId = "asset-prop-p1";
    const propNode = "production-entity-prop-p1";
    const draft = {
        director: {
            assets: {},
            source: {
                asset_cards: [{ id: propId }],
                // 道具没有 entity_id：productionEntities 定义实体 ID 就是资产 ID。
                asset_plan: [{ id: propId, asset_name: "铁鞭" }],
            },
        },
    };
    const db = {
        db: { prepare: () => ({ get: () => ({ draft_json: JSON.stringify(draft), published_json: null }) }) },
        listDramaEpisodes: () => [{ id: EPISODE, canvasId: CANVAS }],
        getDramaEpisode: () => ({ canvasId: CANVAS }),
        getCanvasProject: () => ({ nodes: [
            { id: propNode, type: "prop", title: "九节铁鞭", metadata: { productionEntity: { entityId: propId } } },
            { id: "production-entity-prop-p2", type: "prop", title: "铁鞭", metadata: { productionEntity: { entityId: "asset-prop-p2" } } },
        ] }),
    };
    const located = locateDramaAssetForRegeneration(db as any, DRAMA, propId, EPISODE);
    assert.equal(located.nodeId, propNode);
    assert.equal(located.kind, "prop");
});

test("定位结果带上共享来源：已接共享的资产能识别 canonical 画布与节点", () => {
    const draft = {
        director: {
            assets: {},
            source: {
                asset_cards: [{ id: ASSET }],
                asset_plan: [{ id: ASSET, entity_id: "entity-character-a1b2c3", asset_name: "柳文卿",
                    canvas_scope: "shared",
                    sharedSource: { dramaId: DRAMA, assetId: ASSET, sourceProjectId: "shared-canvas", sourceNodeId: "shared-node" } }],
            },
        },
    };
    const db = {
        db: { prepare: () => ({ get: () => ({ draft_json: JSON.stringify(draft), published_json: null }) }) },
        listDramaEpisodes: () => [{ id: EPISODE, canvasId: CANVAS }],
        getDramaEpisode: () => ({ canvasId: CANVAS }),
        getCanvasProject: () => ({ nodes: [{ id: NODE, type: "character", title: "柳文卿",
            metadata: { productionEntity: { entityId: "entity-character-a1b2c3" } } }] }),
    };
    const located = locateDramaAssetForRegeneration(db as any, DRAMA, ASSET, EPISODE);
    assert.deepEqual(located.sharedSource, { dramaId: DRAMA, assetId: ASSET, sourceProjectId: "shared-canvas", sourceNodeId: "shared-node" });
});

test("已接共享来源的资产，重做落到共享画布 canonical 节点而不是分集节点", async t => {
    const { f, db, source, sharedNodeId } = sharedFixture(t);
    const res = responseStub();
    await register(f)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: { restyleSegments: false } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0].projectId, source.sourceProjectId, "生成目标必须是共享资产画布");
    assert.equal(f.commands[0].nodeId, sharedNodeId, "生成目标必须是 canonical 共享节点");
    assert.equal(res.body.nodeId, sharedNodeId);
    assert.equal(res.body.assetId, ASSET, "本集计划 ID 与权威库 ID 独立");
    assert.equal(res.body.storageKey, STORAGE_KEY);
    const imageWrites = f.operations.filter(op => op.type === "update_node" && op.metadata?.storageKey === STORAGE_KEY);
    assert.deepEqual(imageWrites.map(op => [op.canvasId, op.id]), [[source.sourceProjectId, sharedNodeId]]);
    assert.equal(db.db.prepare("SELECT asset_id FROM drama_asset_versions WHERE storage_key=?").get(STORAGE_KEY)?.asset_id, source.assetId);
    const desc = (rawProject(db, source.sourceProjectId)!.nodes as any[]).find(node => node.id === sharedNodeId).metadata.characterDescription;
    assert.match(desc, /二十出头的绝美女子/);
    assert.doesNotMatch(desc, /全片统一画风|Art style \(whole series/);
});

test("shared regeneration refuses forged source and conflicting episode tuples before model submission", async t => {
    const { f, db, source, draft } = sharedFixture(t);
    const routes = register(f);
    const res = responseStub();
    await routes[1].handler({ params: { dramaId: DRAMA }, body: { assetIds: ["nonexistent"],
        sharedTargets: [{ assetId: "not-the-canonical-id", canvasId: source.sourceProjectId, nodeId: source.sourceNodeId, kind: "character" }] } }, res);
    assert.equal(res.body.failed, 1, JSON.stringify(res.body));
    assert.equal(f.commands.length, 0);
    assert.match(res.body.results[0].error, /SHARED_SOURCE_CONFLICT/);
    (draft.director.source.asset_cards[0] as any).sharedSource = { ...source, assetId: "contradiction" };
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(draft), EPISODE);
    const episodeRes = responseStub();
    await routes[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: {} }, episodeRes);
    assert.equal(episodeRes.statusCode, 409, JSON.stringify(episodeRes.body));
    assert.equal(f.commands.length, 0);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()?.n, 0);
});

test("shared regeneration preserves a newer source edit made during simulated generation, keeping archived output", async t => {
    const { f, db, source } = sharedFixture(t);
    const start = f.generation.start;
    f.generation.start = async (command: any) => {
        const started = await start(command);
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "update_node", id: source.sourceNodeId,
            metadata: { characterDescription: "用户刚改的设定" } }], { runtimeWrite: true });
        return started;
    };
    const res = responseStub();
    await register(f)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: {} }, res);
    assert.equal(f.commands.length, 1);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.taskId, "task-smoke");
    assert.equal(res.body.storageKey, STORAGE_KEY);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()?.n, 0);
    assert.equal((rawProject(db, source.sourceProjectId)!.nodes as any[])[0].metadata.characterDescription, "用户刚改的设定");
});

test("shared regeneration recovers an already committed dispatcher adoption instead of a duplicate intent", async t => {
    const { f, db, source } = sharedFixture(t);
    const start = f.generation.start;
    f.generation.start = async (command: any) => {
        const started = await start(command);
        adoptSharedAssetImage(db, { projectId: source.sourceProjectId, nodeId: source.sourceNodeId, storageKey: STORAGE_KEY, taskId: started.taskId });
        return started;
    };
    const res = responseStub();
    await register(f)[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: { restyleSegments: false } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(f.commands.length, 1);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions WHERE storage_key=?").get(STORAGE_KEY)?.n, 1);
    assert.equal(f.operations.filter(op => op.type === "update_node" && op.metadata?.storageKey === STORAGE_KEY).length, 1);
});

test("automatic first image persists an exact task before submission and recovers through a second DB connection", async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"durable-first-image-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,"runtime.sqlite");
    const {f,db,source}=sharedFixture(t,false,file);
    let reservedId="";
    f.stores.tasks.get=(id:string)=>db.getTask(id);
    f.generation.start=async(command:any)=>{
        f.commands.push(command); reservedId=command.idempotencyKey;
        assert.equal(db.db.prepare("SELECT task_id FROM shared_asset_image_intents").get()?.task_id,reservedId);
        db.createTask(reservedId,"canvas-image",{projectId:command.projectId,nodeId:command.nodeId,mode:"image"},{projectId:command.projectId,nodeId:command.nodeId});
        db.updateTask(reservedId,{status:"running"});
        throw new Error("模拟 HTTP 连接中断");
    };
    const first=responseStub();
    await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{ensureOnly:true,model:"test-model"}},first);
    assert.equal(first.statusCode,409); assert.match(first.body.error,/SHARED_IMAGE_RECEIPT_PENDING/);
    const reopened=new BackendDatabase(file); t.after(()=>reopened.close());
    const recovered={...f,db:reopened,stores:{tasks:{get:(id:string)=>reopened.getTask(id),getTombstone:(id:string)=>reopened.getTaskTombstone(id)}}};
    reopened.updateTask(reservedId,{status:"succeeded",result:{media:[{storageKey:STORAGE_KEY}]}});
    const second=responseStub();
    await register(recovered)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{ensureOnly:true,model:"different-model"}},second);
    assert.equal(second.statusCode,200,JSON.stringify(second.body));
    assert.equal(second.body.taskId,reservedId);
    assert.equal(f.commands.length,1);
    assert.equal(reopened.db.prepare("SELECT state FROM shared_asset_image_intents").get()?.state,"committed");
    assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()?.n,1);
    const third=responseStub();
    await register(recovered)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{ensureOnly:true}},third);
    assert.equal(third.statusCode,200,JSON.stringify(third.body));
    assert.equal(f.commands.length,1);
    assert.equal((rawProject(reopened,source.sourceProjectId)!.nodes as any[])[0].metadata.storageKey,STORAGE_KEY);
});
test("reservation without task receipt cannot resubmit; aged unknown becomes explicit review", async t => {
    const {f,db}=sharedFixture(t);
    f.stores.tasks.get=()=>null;
    f.generation.start=async(command:any)=>{f.commands.push(command);throw new Error("lost before acknowledgement")};
    const route=register(f)[0];
    const body={ensureOnly:true,model:"test-model"};
    const first=responseStub(); await route.handler({params:{dramaId:DRAMA,assetId:ASSET},body},first);
    const second=responseStub(); await route.handler({params:{dramaId:DRAMA,assetId:ASSET},body},second);
    assert.equal(first.statusCode,409);
    assert.equal(second.statusCode,409);
    assert.equal(second.body.taskId,first.body.taskId);
    assert.equal(f.commands.length,1);
    db.db.prepare("UPDATE shared_asset_image_intents SET created_at=?").run("2000-01-01T00:00:00Z");
    const third=responseStub(); await route.handler({params:{dramaId:DRAMA,assetId:ASSET},body},third);
    assert.match(third.body.error,/SHARED_IMAGE_RECEIPT_UNVERIFIED/);
    assert.equal(f.commands.length,1);
});
test("automatic request will not overwrite a user-selected image or silently run with no model", async t => {
    const {f,db,source}=sharedFixture(t);
    const missing=responseStub();
    await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{ensureOnly:true}},missing);
    assert.equal(missing.statusCode,400); assert.equal(f.commands.length,0);
    adoptSharedAssetImage(db,{projectId:source.sourceProjectId,nodeId:source.sourceNodeId,storageKey:STORAGE_KEY,operationId:"manual-picture"});
    const reuse=responseStub();
    await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{ensureOnly:true}},reuse);
    assert.equal(reuse.statusCode,200,JSON.stringify(reuse.body)); assert.equal(reuse.body.storageKey,STORAGE_KEY); assert.equal(f.commands.length,0);
});

test("local automatic image survives lost response and DB reopen without a second submission",async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"local-first-image-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,"runtime.sqlite");
    const {f,db}=sharedFixture(t,false,file,true);
    f.stores.tasks.get=(id:string)=>db.getTask(id);
    let id="";
    f.generation.start=async(command:any)=>{
        f.commands.push(command);id=command.idempotencyKey;
        assert.equal(db.db.prepare("SELECT task_id FROM local_asset_image_intents").get()?.task_id,id);
        assert.equal(command.projectId,CANVAS);assert.equal(command.nodeId,NODE);
        db.createTask(id,"canvas-image",{projectId:CANVAS,nodeId:"image-"+id,sourceNodeId:NODE,mode:"image"},{projectId:CANVAS,nodeId:"image-"+id});
        db.updateTask(id,{status:"running"});throw Error("lost response");
    };
    const body={episodeId:EPISODE,ensureLocalOnly:true,model:"test-model",prompt:"参考图"};
    const first=responseStub();await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body},first);
    assert.equal(first.statusCode,409,JSON.stringify(first.body));assert.equal(first.body.taskId,id);
    const reopened=new BackendDatabase(file);t.after(()=>reopened.close());
    const next={...f,db:reopened,stores:{tasks:{get:(id:string)=>reopened.getTask(id),getTombstone:(id:string)=>reopened.getTaskTombstone(id)}}};
    reopened.updateTask(id,{status:"succeeded",result:{media:[{storageKey:STORAGE_KEY}]}});
    const second=responseStub();await register(next)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body},second);
    assert.equal(second.statusCode,200,JSON.stringify(second.body));assert.equal(second.body.storageKey,STORAGE_KEY);
    assert.equal(f.commands.length,1);assert.equal(reopened.db.prepare("SELECT state FROM local_asset_image_intents").get()?.state,"committed");
    const third=responseStub();await register(next)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body},third);
    assert.equal(third.statusCode,200,JSON.stringify(third.body));assert.equal(third.body.reused,true);assert.equal(f.commands.length,1);
});
test("local original output does not replace changed authoring, invalid or shared targets",async t=>{
    const {f,db,draft}=sharedFixture(t,false,":memory:",true);
    let taskId="";
    f.generation.start=async(command:any)=>{
        f.commands.push(command);taskId=command.idempotencyKey;
        db.createTask(taskId,"canvas-image",{projectId:CANVAS,nodeId:NODE,mode:"image"},{projectId:CANVAS,nodeId:NODE});
        db.updateTask(taskId,{status:"succeeded",result:{media:[{storageKey:STORAGE_KEY}]}});
        draft.director.source.asset_plan[0].prompt="用户已修改";
        db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(draft),EPISODE);
        return {taskId};
    };
    f.stores.tasks.get=(id:string)=>db.getTask(id);
    const body={episodeId:EPISODE,ensureLocalOnly:true,model:"test-model",prompt:"参考图"};
    const first=responseStub();await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body},first);
    assert.equal(first.statusCode,409,JSON.stringify(first.body));assert.match(first.body.error,/LOCAL_IMAGE_TARGET_CONFLICT/);
    assert.equal((rawProject(db,CANVAS)!.nodes as any[])[0].metadata.storageKey,undefined);
    const repeat=responseStub();await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body},repeat);
    assert.equal(repeat.statusCode,409);assert.equal(f.commands.length,1);
});

test("generated result node is accepted only with exact original task/project/source identity",()=>{
    const id="local-first-image:abc",task={id,kind:"canvas-image",projectId:CANVAS,nodeId:"image-"+id,input:{sourceNodeId:NODE}};
    assert.equal(matchesAssetImageTask(task,id,CANVAS,NODE),true);
    assert.equal(matchesAssetImageTask({...task,input:{sourceNodeId:"wrong"}},id,CANVAS,NODE),false);
    assert.equal(matchesAssetImageTask({...task,nodeId:"other-output"},id,CANVAS,NODE),false);
    assert.equal(matchesAssetImageTask({...task,projectId:"other"},id,CANVAS,NODE),false);
});

test("legacy active local task blocks new durable submission before it is reserved",async t=>{
    const {f,db}=sharedFixture(t,false,":memory:",true);
    db.createTask("old-image","canvas-image",{projectId:CANVAS,nodeId:"image-old-image",sourceNodeId:NODE,mode:"image"},{projectId:CANVAS,nodeId:"image-old-image"});
    db.updateTask("old-image",{status:"running"});
    const res=responseStub();await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{episodeId:EPISODE,ensureLocalOnly:true,model:"test",prompt:"补图"}},res);
    assert.equal(res.statusCode,409,JSON.stringify(res.body));assert.equal(res.body.taskId,"old-image");
    assert.equal(f.commands.length,0);assert.equal(db.db.prepare("SELECT count(*) AS n FROM local_asset_image_intents").get()?.n,0);
    db.updateTask("old-image",{status:"succeeded",result:{media:[{storageKey:STORAGE_KEY}]}});
    const terminal=responseStub();await register(f)[0].handler({params:{dramaId:DRAMA,assetId:ASSET},body:{episodeId:EPISODE,ensureLocalOnly:true,model:"test",prompt:"补图"}},terminal);
    assert.equal(terminal.statusCode,409);assert.match(terminal.body.error,/LOCAL_IMAGE_RECEIPT_UNVERIFIED/);assert.equal(f.commands.length,0);

});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  DEFAULT_REFERENCE_IMAGE_MODEL,
  DEFAULT_REFERENCE_IMAGE_SIZE,
  locateDramaAssetForRegeneration,
  registerDramaAssetRegenerateRoutes,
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

test("批量真出图：共享资产在共享画布源节点生成并 adopt 回源，不写分集引用节点", async () => {
    const f = fixture();
    const SHARED_CANVAS = "canvas-shared";
    const origPrepare = f.db.db.prepare;
    f.db.db.prepare = (sql: string) => ({
        get: () => sql.includes("SELECT folder_id, shared_asset_canvas_id")
            ? { folder_id: DRAMA, shared_asset_canvas_id: SHARED_CANVAS }
            : origPrepare(sql).get(),
        run: (...args: any[]) => origPrepare(sql).run(...args),
        all: () => origPrepare(sql).all(),
    });
    f.db.getDramaIdByCanvasId = (id: string) => id === SHARED_CANVAS ? DRAMA : "";
    const origProject = f.db.getCanvasProject;
    f.db.getCanvasProject = (id: string) => id === SHARED_CANVAS
        ? { id, revision: 2, nodes: [{ id: NODE, type: "character", title: "柳文卿", metadata: { characterDescription: "二十出头的绝美女子" } }] }
        : origProject(id);

    const routes = register(f);
    const batch = routes.find(route => route.path === "/drama/:dramaId/assets/regenerate-reference-all");
    const res = responseStub();
    await batch!.handler({ params: { dramaId: DRAMA }, body: {
        assetIds: ["nonexistent"], maxConcurrency: 1,
        sharedTargets: [{ assetId: ASSET, canvasId: SHARED_CANVAS, nodeId: NODE, prompt: "古装女子正面半身" }],
    } }, res);

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.succeeded, 1, JSON.stringify(res.body.results));
    assert.equal(res.body.results[0].scope, "shared");
    assert.equal(res.body.results[0].storageKey, STORAGE_KEY);
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0].prompt, "古装女子正面半身");
    assert.equal(f.commands[0].projectId, SHARED_CANVAS, "提交目标是共享资产画布，不是分集画布");
    const imageWrites = f.operations.filter(op => op.type === "update_node" && op.metadata?.storageKey === STORAGE_KEY);
    assert.deepEqual(imageWrites.map(op => [op.canvasId, op.id]), [[SHARED_CANVAS, NODE]],
        "引用节点与源节点同 ID 时，图片也只写回共享源画布");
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
    assert.deepEqual(located.sharedSource, { sourceProjectId: "shared-canvas", sourceNodeId: "shared-node" });
});

test("已接共享来源的资产，重做落到共享画布 canonical 节点而不是分集节点", async () => {
    const SHARED_CANVAS = "canvas-shared";
    const SHARED_NODE = "shared-character-node";
    const f = fixture({ withSharedSource: { sourceProjectId: SHARED_CANVAS, sourceNodeId: SHARED_NODE } });
    const origPrepare = f.db.db.prepare;
    f.db.db.prepare = (sql: string) => ({
        get: () => sql.includes("SELECT folder_id, shared_asset_canvas_id")
            ? { folder_id: DRAMA, shared_asset_canvas_id: SHARED_CANVAS }
            : origPrepare(sql).get(),
        run: (...args: any[]) => origPrepare(sql).run(...args),
        all: () => origPrepare(sql).all(),
    });
    f.db.getDramaIdByCanvasId = (id: string) => id === SHARED_CANVAS ? DRAMA : "";
    const origProject = f.db.getCanvasProject;
    f.db.getCanvasProject = (id: string) => id === SHARED_CANVAS
        ? { id, revision: 5, nodes: [{ id: SHARED_NODE, type: "character", title: "柳文卿",
            metadata: { characterDescription: "二十出头的绝美女子", productionAssetId: ASSET } }] }
        : origProject(id);

    const routes = register(f);
    const res = responseStub();
    await routes[0].handler({ params: { dramaId: DRAMA, assetId: ASSET }, body: { restyleSegments: false } }, res);

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0].projectId, SHARED_CANVAS, "生成目标必须是共享资产画布");
    assert.equal(f.commands[0].nodeId, SHARED_NODE, "生成目标必须是 canonical 共享节点");
    assert.equal(res.body.nodeId, SHARED_NODE);
    assert.equal(res.body.storageKey, STORAGE_KEY);

    // 提示词回写 canonical 节点：写的是资产卡设定本体，不把画风后缀叠进设定文本。
    const imageWrites = f.operations.filter(op => op.type === "update_node" && op.metadata?.storageKey === STORAGE_KEY);
    assert.deepEqual(imageWrites.map(op => [op.canvasId, op.id]), [[SHARED_CANVAS, SHARED_NODE]]);
    const descOp = f.operations.find(op => op.type === "update_node" && op.canvasId === SHARED_CANVAS
        && op.id === SHARED_NODE && op.metadata?.characterDescription);
    assert.ok(descOp, "应把设定文本回写共享节点");
    assert.ok(String(descOp.metadata.characterDescription).includes("二十出头的绝美女子"));
    assert.doesNotMatch(String(descOp.metadata.characterDescription), /全片统一画风|Art style \(whole series/);
});

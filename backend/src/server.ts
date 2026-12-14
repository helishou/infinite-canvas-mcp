import express, {
  type NextFunction,
  type Request,
  type Response,
  type Express,
} from "express";
import crypto from "node:crypto";
import { gzip } from "node:zlib";
import { summarizeCanvasState, validateCanvasStateInput, type StateInput } from "@basketikun/canvas-agent/state-summary";
import { EPISODE_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { assetConsumers, sourceOf, type AssetWriteCommand } from "./canvas/drama-asset-library.js";
import { ensureProductionCanvas, productionCanvasContext } from "./drama/production-canvas.js";
import { sharedAssetVersionsForAsset } from "./drama/shared-assets.js";
import { episodeCanvasRead } from "./drama/episode-read.js";
import { withDerivedStoryboardTracks } from "./drama/storyboard-track.js";
import { publicRecoverySummary } from "./drama/media-recovery.js";

import {
  type ResolvedConfig,
  DATA_DIR,
  ensureDataDirs,
  loadRootConfig,
  saveRootConfig,
  loadFrontendSettings,
  type FrontendSettings,
} from "./config.js";
import type {
  Asset,
  AssetFolder,
  CanvasFolder,
  CanvasProject,
  GenerationLog,
  GenerationLogStatus,
  RuntimeTask,
  RuntimeTaskStatus,
} from "./db.js";
import { createLogger } from "./logger.js";
import { wouldWipeAiChannels } from "./ai-config-guard.js";
import { createStores } from "./stores/index.js";
import type {
  GenerationLogInput,
  LogDeleteScope,
  Stores,
} from "./stores/types.js";
import { BackendEventBus, type CanvasEventSource } from "./events.js";
import type { CanvasOperation } from "./canvas/project-ops.js";
import type { CanvasRealtimeHub } from "./canvas/realtime-hub.js";
import { diagnoseCanvasProject } from "./canvas/project-diagnostics.js";
import { diagnoseH3Clips } from "./canvas/h3-diagnose.js";
import { syncCharacterAssetsForProject } from "./canvas/character-asset-on-open.js";
import {
  detectLineInset,
  type DetectLineInsetParams,
} from "./canvas/image-split-detect.js";
import { runImageOps } from "./canvas/image-ops-run.js";
import {
  CANVAS_TASKS_PATH,
  CANVAS_TASK_ROUTE,
  canvasTaskActionRoute,
} from "@basketikun/canvas-agent/generation-api";
import type { H3ConfirmationAction } from "./canvas/h3-runner.js";
import {
  isLocalConnection,
  registerConnectionRoutes,
} from "./server/connection-routes.js";
import { effectiveClientAddress, isLanAuthBypassed } from "./server/lan-access-policy.js";
import { registerLocalModelProxyRoutes } from "./server/local-model-proxy.js";
import { CanvasDraftSessionLeases } from "./canvas/draft-session-leases.js";
import { registerMcpObservabilityRoutes } from "./server/mcp-observability-routes.js";
import { registerMcpExportRoutes, type McpSnapshotExports } from "./server/mcp-export-routes.js";
import { CHARACTER_VOICE_COMPRESSION_THRESHOLD_BYTES, prepareCharacterVoiceUpload } from "./server/character-voice-compression.js";
import { redactInlineMedia } from "./engine-contract/redact-inline-media.js";
import { CANVAS_TRANSLATION_TARGETS, translateCanvasText, translateH3PromptBatch, type CanvasTranslationTarget } from "./canvas/translation.js";
import { safeOperationPath, watchHttpOperation } from "./engine-contract/slow-operation.js";
import { recentSlowOperations, withSlowDiagnostics } from "./engine-contract/slow-operation-diagnostics.js";
import { registerVideoShotDetectionRoute } from "./server/video-shot-detection.js";
import { registerCameraLibraryRoutes } from "./server/camera-library.js";
import { registerAchengSkillsRoutes } from "./server/acheng-skills-routes.js";
import { registerSkillMarketRoutes } from "./server/skill-market-routes.js";
import { registerStyleProfileRoutes } from "./server/style-profile-routes.js";
import { resolveTaskLivePreview } from "./canvas/engine-preview.js";

const logger = createLogger("backend");

/** startServer 的可选依赖（comfy 路由由 index.ts 单独挂载）。 */
export type ServerDeps = {
  devReloadMiddleware?: import("express").RequestHandler;
  snapshotExports?: McpSnapshotExports;
  /** 可选的 ComfyUI 状态提供者：画布不再直连 8188，健康检查里只做透传展示。 */
  comfy?: { status: () => Promise<unknown> };
  events?: BackendEventBus;
  stores?: Stores;
  cancelTask?: (task: RuntimeTask) => RuntimeTask;
  reclaimTask?: (task: RuntimeTask) => RuntimeTask | Promise<RuntimeTask>;
  retryTask?: (task: RuntimeTask) => RuntimeTask | Promise<RuntimeTask>;
  resolveH3Confirmation?: (id: string, action: H3ConfirmationAction) => RuntimeTask;
  prepareAiConfig?: (config: unknown) => unknown | Promise<unknown>;
  /** 分集改名后同步制作稿场次名与画布 H3 节点标题；由 index.ts 注入 EpisodeProductionService。 */
  renameEpisodeTitle?: (episodeId: string, oldTitle: string, newTitle: string) => Promise<void>;
};

/**
 * 网页实时选区（presence）来源，由 index.ts 在 CanvasRealtimeHub 创建后注入。
 * view=selection 读取时合并它，使网页上直接点选的节点也能被工具读到。
 */
let selectionRealtime: Pick<CanvasRealtimeHub, "participants"> | undefined;
export function setSelectionRealtime(realtime: Pick<CanvasRealtimeHub, "participants"> | undefined) {
  selectionRealtime = realtime;
}

/** 启动总后台 HTTP 服务，返回 Express app（listen 由 index.ts 负责）。 */
export function startServer(
  db: Parameters<typeof createStores>[0],
  config: ResolvedConfig,
  deps: ServerDeps = {},
) {
  const stores: Stores = deps.stores ?? createStores(db);
  const events = deps.events ?? new BackendEventBus();
  db.onCanvasCommit((commit) => {
    events.publishCanvasDelta({
      entityId: commit.projectId,
      revision: commit.revision,
      operations: commit.operations,
      operationResults: commit.operationResults,
      updatedAt: commit.updatedAt,
      operationId: commit.operationId,
      source: commit.source as CanvasEventSource,
    });
    for (const asset of db.listSharedAssetRecordsForProject(commit.projectId)) {
      const source = sourceOf(asset);
      if (source?.sourceProjectId === commit.projectId) events.publish({ type: "asset.updated", entityId: asset.id, payload: db.getAsset(asset.id) });
    }
    for (const assetId of commit.deletedAssetIds || []) events.publish({ type: "asset.updated", entityId: assetId, payload: { deleted: 1 } });
    for (const update of commit.productionUpdates || []) events.publish({ type: "drama-production.updated", entityId: update.entityId, payload: { revision: update.revision, ...(update.reason ? { reason: update.reason } : {}) } });
  });
  const app = express();
  /**
   * JSON 响应 gzip：画布列表接口会带全部节点（实测 107 个项目 ≈ 22 MB），
   * 不压缩时浏览器解析 + 传输都是秒级。这里只压 >=1KB 的 JSON，
   * gzip 走 zlib 线程池，不阻塞事件循环。
   */
  app.use((req, res, next) => {
    if (!String(req.headers["accept-encoding"] || "").includes("gzip")) return next();
    const sendJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      let text: string;
      try {
        text = JSON.stringify(body);
      } catch {
        return sendJson(body);
      }
      if (!text || text.length < 1024) return sendJson(body);
      gzip(Buffer.from(text, "utf8"), (error, buffer) => {
        if (error) {
          sendJson(body);
          return;
        }
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-encoding", "gzip");
        res.setHeader("content-length", String(buffer.length));
        res.setHeader("vary", "Accept-Encoding");
        res.end(buffer);
      });
      return res;
    }) as typeof res.json;
    return next();
  });
  const eventStreams = new Set<Response>();
  let drainingConnections = false;
  if (deps.devReloadMiddleware) app.use(deps.devReloadMiddleware);
  const draftSessionLeases = new CanvasDraftSessionLeases();
  const FRONTEND_SETTINGS_KEY = "frontend.settings";
  const STRUCTURED_SETTING_KEYS = new Map([
    ["webdav", "webdav.config"],
    ["prompt-sources", "prompt.sources"],
    ["custom-prompts", "prompts.custom"],
    ["image-workbench-references", "image-workbench.references"],
  ]);
  if (stores.settings.get(FRONTEND_SETTINGS_KEY) === undefined) {
    const legacy = loadFrontendSettings();
    if (Object.keys(legacy).length)
      stores.settings.set(FRONTEND_SETTINGS_KEY, legacy);
  }
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100mb" }));

  // ── CORS ─────────────────────────────────────────────────────────────
  // Allow-Headers 走 reflect 模式：把预检请求里的
  // Access-Control-Request-Headers 原样回给 Access-Control-Allow-Headers。
  // 这样新加自定义 header（x-media-* 之类）不用每次都改这里。
  // 注意：reflect 模式要求 Allow-Origin 是 echo（不能 *），
  // 且 Allow-Credentials 必须是 true。
  const CORS_ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
  // reflect 之外保留一组明确白名单（防止浏览器没发 Request-Headers
  // 时，比如简单 GET 请求没有预检，Allow-Headers 还是空）。
  const CORS_ALLOWED_HEADERS_DEFAULT =
    "Content-Type, Authorization, x-media-name, x-media-width, x-media-height, x-media-duration-ms, x-media-category";
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origins = config.origins ?? [];
    const origin = req.headers.origin;
    if (origin && !origins.includes(origin)) {
      res.status(403).json({ ok: false, error: "origin not allowed" });
      return;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS);
    // 预检请求：reflect 客户端请求的 header；非预检：给默认白名单
    const requestHeaders = req.headers["access-control-request-headers"];
    res.setHeader(
      "Access-Control-Allow-Headers",
      typeof requestHeaders === "string" && requestHeaders
        ? requestHeaders
        : CORS_ALLOWED_HEADERS_DEFAULT,
    );
    // OPTIONS 预检请求直接返回，不进入后续 middleware（auth 等会拦截）。
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // ── Token 鉴权（/health 和 /config 免鉴权） ────────────────────────
  app.use((req: Request, res: Response, next: NextFunction) => {
    const url = req.url!.split("?")[0];
    if (url === "/health" || url === "/config") return next();
    const clientAddress = effectiveClientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], process.env.INFINITE_CANVAS_DEV_WATCH === "1");
    if (isLanAuthBypassed(clientAddress, config.listenHost)) return next();
    // Codex 插件连接本机共享 MCP 时使用 loopback；该豁免只覆盖 MCP 路由，
    // 并同时校验 socket、Host 与 Origin，不能被远端请求或本机代理头伪造。
    if (url === "/mcp" && isLocalConnection(req)) return next();
    // 只读媒体端点免 token：浏览器来源已由上方 CORS 白名单限制，且媒体 URL 内嵌的
    // token 会在 backend 重启后失效，豁免后可避免历史产物在 token 轮换后 401 而“消失”。
    // 仅豁免 GET/HEAD 读取类端点，写入类（如 POST /runtime/media）仍受 token 保护；
    // HEAD 必须一起豁免：跨域下载方（FileSaver 的 corsEnabled）先用 HEAD 探测可用性，
    // 401 会让浏览器退化成新标签页打开，视频节点下载因此拿不到文件。
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (url === "/media" ||
        url.startsWith("/media/") ||
        url.startsWith("/camera-library/media/") ||
        url.startsWith("/runtime/media-file"))
    )
      return next();
    const token =
      (req.query.token as string | undefined) ||
      req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (token !== config.token) {
      return void res.status(401).json({ ok: false, error: "invalid token" });
    }
    next();
  });

  // ── 慢请求本地遥测 ───────────────────────────────────────────────────
  // SSE（/mcp、/events）与媒体下载的连接存活时间不是请求耗时：按首字节计时，
  // 否则一条挂着的长连接会长期占满统计，把真实慢请求挤出去。
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "OPTIONS") return next();
    const watch = watchHttpOperation(withSlowDiagnostics(logger), `${req.method} ${safeOperationPath(req.path)}`, {}, () => String(res.getHeader("content-type") ?? ""));
    const originalWriteHead = res.writeHead;
    res.writeHead = function writeHead(this: Response, ...args: unknown[]) {
      const result = (originalWriteHead as (...rest: unknown[]) => Response).apply(this, args);
      const contentType = String(this.getHeader("content-type") ?? "");
      if (contentType.toLowerCase().startsWith("text/event-stream")) eventStreams.add(this);
      watch.markFirstByte(contentType);
      return result;
    } as Response["writeHead"];
    const finish = (outcome: string) => {
      eventStreams.delete(res);
      watch.finish(outcome, String(res.getHeader("content-type") ?? ""));
    };
    res.once("finish", () => {
      if (drainingConnections) req.socket.end();
      finish(`http-${res.statusCode}`);
    });
    res.once("close", () => finish("connection-closed"));
    next();
  });

  // ── 公共路由 ─────────────────────────────────────────────────────────
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      protocolVersion: 1,
      node: process.version,
      pid: process.pid,
    });
  });
  app.get("/config", (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    // 本机来源始终可读 /config：判断依据是「客户端确实是本机」（isLocalConnection 已要求
    // 真实回环 socket 对端 + 回环 Host + 非外部 Origin），与后端绑定在 127.0.0.1 还是
    // 0.0.0.0 无关。原先把披露绑到 listenHost!=="0.0.0.0"，一旦开启局域网绑定就会让本机
    // 浏览器也丢掉回环自动披露——轮换密钥后旧客户端既过不了业务接口、又打不开 /config
    // 取新值，永久静默卡在 invalid token，无人自愈。远端调用方不受影响（其真实对端非回环）。
    const localDiscoveryAllowed = isLocalConnection(req);
    const clientAddress = effectiveClientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], process.env.INFINITE_CANVAS_DEV_WATCH === "1");
    if (
      !localDiscoveryAllowed &&
      !isLanAuthBypassed(clientAddress, config.listenHost) &&
      token !== config.token
    )
      return void res
        .status(401)
        .json({
          ok: false,
          error: "远端或局域网开放模式请手动提供后台密钥",
          hasToken: true,
        });
    res.json({
      ok: true,
      protocolVersion: 1,
      url: config.url,
      token: config.token,
      hasToken: true,
    });
  });
  registerConnectionRoutes(app, config, stores.settings);
  registerLocalModelProxyRoutes(app);
  registerCameraLibraryRoutes(app);
  registerAchengSkillsRoutes(app);
  registerSkillMarketRoutes(app);
  registerStyleProfileRoutes(app);
  app.post("/canvas/draft-sessions/:owner/acquire", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.body?.holderId === "string" ? req.body.holderId.trim() : "";
    if (!owner || !holderId)
      return void res
        .status(400)
        .json({ ok: false, error: "owner 和 holderId 必填" });
    const lease = draftSessionLeases.acquire(owner, holderId);
    if (!lease.owned)
      return void res.status(409).json({
        ok: false,
        code: "DRAFT_SESSION_LEASE_HELD",
        error: "这份草稿仍由另一窗口使用",
        lease,
      });
    res.json({ ok: true, lease });
  });
  app.get("/canvas/draft-sessions/:owner/lease", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.query.holderId === "string" ? req.query.holderId.trim() : "";
    if (!owner)
      return void res.status(400).json({ ok: false, error: "owner 必填" });
    res.json({
      ok: true,
      lease: draftSessionLeases.status(owner, holderId || undefined),
    });
  });
  app.post("/canvas/draft-sessions/:owner/release", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.body?.holderId === "string" ? req.body.holderId.trim() : "";
    if (!owner || !holderId)
      return void res
        .status(400)
        .json({ ok: false, error: "owner 和 holderId 必填" });
    res.json({
      ok: true,
      released: draftSessionLeases.release(owner, holderId),
    });
  });
  app.get("/data-dir", (_req, res) => {
    const root = loadRootConfig();
    res.json({
      ok: true,
      dataDir: DATA_DIR,
      configuredDataDir: root.dataDir || null,
    });
  });
  app.post("/data-dir", (req, res) => {
    const { dataDir } = req.body as { dataDir?: string };
    if (dataDir !== undefined) {
      if (!path.isAbsolute(dataDir))
        return void res
          .status(400)
          .json({ ok: false, error: "dataDir 必须是绝对路径" });
      const root = loadRootConfig();
      root.dataDir = dataDir.trim() || undefined;
      saveRootConfig(root);
      // 重新解析 DATA_DIR（动态更新运行时的路径常量）。
      // 注意：已有数据文件仍在旧目录，新路径在 backend 重启后生效。
      // 如需迁移数据，需手动移动文件并更新路径。
    }
    const root = loadRootConfig();
    res.json({
      ok: true,
      dataDir: DATA_DIR,
      configuredDataDir: root.dataDir || null,
    });
  });
  // ── Frontend settings ───────────────────────────────────────────────
  app.get("/settings", (_req, res) => {
    res.json({
      ok: true,
      settings: stores.settings.get(FRONTEND_SETTINGS_KEY) || {},
    });
  });
  app.patch("/settings", (req, res) => {
    const patch = req.body as Partial<FrontendSettings>;
    if (!patch || typeof patch !== "object") {
      return void res
        .status(400)
        .json({ ok: false, error: "请求体必须是对象" });
    }
    const current = stores.settings.get(FRONTEND_SETTINGS_KEY);
    const settings = {
      ...(current && typeof current === "object" && !Array.isArray(current)
        ? current
        : {}),
      ...patch,
    };
    stores.settings.set(FRONTEND_SETTINGS_KEY, settings);
    events.publish({
      type: "settings.updated",
      entityId: FRONTEND_SETTINGS_KEY,
      payload: { synced: true },
    });
    res.json({ ok: true, settings });
  });
  app.get("/settings/data/:scope", (req, res) => {
    const key = STRUCTURED_SETTING_KEYS.get(String(req.params.scope || ""));
    if (!key)
      return void res.status(404).json({ ok: false, error: "未知设置域" });
    res.json({ ok: true, value: stores.settings.get(key) ?? null });
  });
  app.put("/settings/data/:scope", (req, res) => {
    const key = STRUCTURED_SETTING_KEYS.get(String(req.params.scope || ""));
    if (!key)
      return void res.status(404).json({ ok: false, error: "未知设置域" });
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, "value"))
      return void res.status(400).json({ ok: false, error: "value 必填" });
    stores.settings.set(key, req.body.value);
    events.publish({
      type: "settings.updated",
      entityId: key,
      payload: { synced: true },
    });
    res.json({ ok: true, value: req.body.value });
  });
  const AI_CONFIG_KEY = "ai.config";
  app.get("/settings/ai-config", (_req, res) => {
    res.json({ ok: true, config: stores.settings.get(AI_CONFIG_KEY) || null });
  });
  app.put("/settings/ai-config", async (req, res) => {
    let config = req.body?.config;
    if (!config || typeof config !== "object" || Array.isArray(config))
      return void res
        .status(400)
        .json({ ok: false, error: "AI 配置必须是对象" });
    // 常驻 bug 闸门：一次带空 channels 的保存会把用户全部渠道抹掉，且下次加载空配置会自我维持。
    // 归一前用原始 incoming 判定，避免 normalizeConfig 把「缺 channels」也变成 [] 后无法区分。
    if (req.body?.allowEmptyChannels !== true && wouldWipeAiChannels(stores.settings.get(AI_CONFIG_KEY), config)) {
      const currentChannels = Array.isArray((stores.settings.get(AI_CONFIG_KEY) as Record<string, unknown> | undefined)?.channels)
        ? ((stores.settings.get(AI_CONFIG_KEY) as Record<string, unknown>).channels as unknown[]).length
        : 0;
      return void res.status(409).json({
        ok: false,
        code: "AI_CONFIG_CHANNEL_WIPE_BLOCKED",
        error: `拒绝保存：新配置没有任何渠道，将清空当前 ${currentChannels} 个渠道。若确实要清空，请显式传 allowEmptyChannels:true。`,
      });
    }
    if (deps.prepareAiConfig) config = await deps.prepareAiConfig(config);
    stores.settings.set(AI_CONFIG_KEY, config);
    events.publish({
      type: "settings.updated",
      entityId: AI_CONFIG_KEY,
      payload: { synced: true },
    });
    res.json({ ok: true });
  });

  // 画布右键翻译：走设置里选定的文本模型（ai.config.translationModel），不再依赖第三方翻译 API。
  app.post("/translation/text", async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const target = typeof req.body?.target === "string" ? req.body.target.trim() : "";
    if (!CANVAS_TRANSLATION_TARGETS.includes(target as CanvasTranslationTarget)) return void res.status(400).json({ ok: false, error: "target 仅支持 zh-CN 或 en" });
    try {
      const mode = typeof req.body?.mode === "string" ? req.body.mode.trim() : "default";
      if (Array.isArray(req.body?.items)) {
        if (mode !== "h3-prompt" || target !== "en") return void res.status(400).json({ ok: false, error: "批量翻译只支持 H3 英文提示词" });
        const items = req.body.items.map((item: any) => ({ id: String(item?.id || ""), text: String(item?.text || "") }));
        const translations = await translateH3PromptBatch(stores, items, controller.signal);
        return void res.json({ ok: true, translations });
      }
      if (!text.trim()) return void res.status(400).json({ ok: false, error: "text 必填" });
      const translatedText = await translateCanvasText(stores, { text, target: target as CanvasTranslationTarget, mode: mode as "default" | "h3-prompt", signal: controller.signal });
      res.json({ ok: true, translatedText });
    } catch (error) {
      if (controller.signal.aborted) return;
      res.status(502).json({ ok: false, error: error instanceof Error ? error.message : "翻译失败" });
    }
  });

  // H3 默认参数是 Backend 权威设置；浏览器 localStorage 只用于一次性迁移。
  const H3_DEFAULTS_KEY = "plugin:minimax-h3:defaults:v1";
  app.get("/plugins/minimax-h3/defaults", (_req, res) => {
    res.json({
      ok: true,
      defaults: stores.settings.get(H3_DEFAULTS_KEY) || null,
    });
  });
  app.put("/plugins/minimax-h3/defaults", (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body))
      return void res
        .status(400)
        .json({ ok: false, error: "defaults 必须是对象" });
    const settings = { ...(req.body as Record<string, unknown>) };
    if (settings.videoSteps === undefined && settings.steps !== undefined)
      settings.videoSteps = settings.steps;
    delete settings.steps;
    // layout 是「设为默认参数」随参数保存的布局快照（节点宽高 + 各模块宽高）。
    // 调用方不发 layout（例如 MCP 保存生成参数）时保留上一次的快照，避免顺手把布局清掉。
    if (settings.layout === undefined) {
      const previous = stores.settings.get(H3_DEFAULTS_KEY) as { layout?: unknown } | null;
      if (previous && typeof previous === "object" && previous.layout !== undefined)
        settings.layout = previous.layout;
    }
    // 生成参数保存是局部更新；保留由模板管理器维护、但普通参数表单不会提交的字段。
    // 显式传入 [] 仍可清空，避免保存默认参数或 MCP 更新时静默丢失自定义模板。
    const previous = stores.settings.get(H3_DEFAULTS_KEY) as Record<string, unknown> | null;
    if (previous && typeof previous === "object") {
      for (const key of ["styleTemplates", "deletedStyleTemplateIds"] as const) {
        if (settings[key] === undefined && previous[key] !== undefined)
          settings[key] = previous[key];
      }
    }
    stores.settings.set(H3_DEFAULTS_KEY, settings);
    events.publish({
      type: "settings.updated",
      entityId: H3_DEFAULTS_KEY,
      payload: settings,
    });
    res.json({ ok: true, defaults: settings });
  });
  app.delete("/plugins/minimax-h3/defaults", (_req, res) => {
    stores.settings.delete(H3_DEFAULTS_KEY);
    events.publish({
      type: "settings.updated",
      entityId: H3_DEFAULTS_KEY,
      payload: null,
    });
    res.json({ ok: true, defaults: null });
  });

  // ── Runtime status ────────────────────────────────────────────────
  app.get("/runtime/status", async (_req, res) => {
    const extra: Record<string, unknown> = {
      sqlite: true,
      node: process.version,
      slowOperations: recentSlowOperations(),
    };
    if (deps.comfy) extra.comfyui = await deps.comfy.status();
    res.json({ ok: true, ...extra });
  });
  app.get("/events", (req, res) => {
    res
      .status(200)
      .set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    res.flushHeaders();
    let closed = false;
    const write = (event: import("./events.js").BackendEvent) => {
      if (closed) return;
      // 客户端（浏览器）断连后写已关闭的 socket 会抛 EPIPE，吞掉以免崩进程。
      try {
        res.write(
          `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      } catch {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      }
    };
    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    const unsubscribe = events.subscribe(write);
    const replay = events.replay(
      req.get("Last-Event-ID") ||
        (typeof req.query.cursor === "string" ? req.query.cursor : undefined),
    );
    if (!replay.reset) replay.events.forEach(write);
    res.write(
      `id: ${replay.cursor}\nevent: events.sync\ndata: ${JSON.stringify({ cursor: replay.cursor, reset: replay.reset })}\n\n`,
    );
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("error", cleanup);
  });

  // ── Canvas projects ──────────────────────────────────────────────────
  registerVideoShotDetectionRoute(app, stores);
  app.get("/canvas/projects", (req, res) => {
    // v7: 画布表无 folder_id 列，过滤改用 ?episodeId=xxx；不传 = 返回全部。
    // 旧的 ?folderId=xxx 参数已废弃，前端通过 /drama 页面用 episodeId 过滤即可。
    const episodeIdParam = req.query.episodeId;
    let filter: { episodeId?: string; id?: string } | undefined;
    if (typeof episodeIdParam === "string" && episodeIdParam) {
      filter = { episodeId: episodeIdParam };
    } else if (typeof req.query.id === "string" && req.query.id) {
      filter = { id: req.query.id };
    }
    // 默认摘要：全量列表实测 22 MB（107 个画布、2882 个节点），摘要只要 10 KB。
    // 需要节点的调用方显式传 ?full=true 或 ?summary=false。
    const useSummary = req.query.full !== "true" && req.query.summary !== "false";
    const projects = useSummary
      ? filter
        ? db.listCanvasProjectSummaries(filter)
        : db.listCanvasProjectSummaries()
      : filter?.episodeId
        ? db.listCanvasProjectsByEpisode(filter.episodeId)
        : stores.projects.list();
    res.json({ ok: true, projects });
  });
  app.get("/canvas/projects/:id", (req, res) => {
    if ((req.query.projection !== undefined || req.query.includeConnections !== undefined) && req.query.view !== "nodes" && req.query.view !== "selection") return void res.status(400).json({ ok: false, error: "projection/includeConnections 仅支持 view=nodes/selection" });
    if (req.query.view === "nodes" || req.query.view === "selection") {
      let nodeIds: string[] = [];
      try {
        const parsed = JSON.parse(String(req.query.nodeIds || "[]"));
        if (!Array.isArray(parsed) || parsed.some(value => typeof value !== "string")) return void res.status(400).json({ ok: false, error: "nodeIds 必须是字符串数组" });
        nodeIds = parsed;
      } catch { return void res.status(400).json({ ok: false, error: "nodeIds JSON 无效" }); }
      const projection = req.query.projection;
      const connections = req.query.includeConnections;
      if (projection !== undefined && (typeof projection !== "string" || !["summary", "media", "generation", "full", "trim"].includes(projection))) return void res.status(400).json({ ok: false, error: "projection 必须为 summary/media/generation/full/trim" });
      if (connections !== undefined && connections !== "true" && connections !== "false") return void res.status(400).json({ ok: false, error: "includeConnections 必须为 true/false" });
      const input: StateInput = { nodeIds, ...(projection !== undefined ? { projection: projection as StateInput["projection"] } : {}), ...(connections !== undefined ? { includeConnections: connections === "true" } : {}) };
      validateCanvasStateInput(input);
      const includeConnections = input.includeConnections ?? projection === undefined;
      let project: Record<string, unknown> | null;
      if (req.query.view === "selection") {
        // 合并持久化选区（select_nodes 协作操作写入）与网页实时选区（presence）。
        // 否则用户在网页上直接点选的节点只存在于实时协作状态，工具读取不到。
        const persisted = db.getCanvasProjectNodeSnapshot(req.params.id, [], true, { includeConnections });
        if (!persisted) return void res.status(404).json({ ok: false, error: "画布不存在" });
        const persistedIds = (persisted.nodes as Array<{ id: string }>).map(node => String(node.id));
        const realtimeIds = selectionRealtime
          ? [...new Set((selectionRealtime.participants(req.params.id) as Array<{ selectedNodeIds?: unknown }>).flatMap(peer => Array.isArray(peer.selectedNodeIds) ? (peer.selectedNodeIds as unknown[]).map(String) : []))]
          : [];
        const effectiveIds = [...new Set([...persistedIds, ...realtimeIds])];
        project = effectiveIds.length
          ? db.getCanvasProjectNodeSnapshot(req.params.id, effectiveIds, false, { includeConnections })
          : persisted;
      } else {
        project = db.getCanvasProjectNodeSnapshot(req.params.id, nodeIds, false, { includeConnections });
      }
      if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
      // nodeIds 保持请求的原样：summarizeCanvasState 用 wanted−found 计算 missingNodeIds，
      // 不能覆盖成实际取到的节点，否则不存在的 id 被静默抹掉（selection 视图则用合并后的有效选区）。
      input.nodeIds = req.query.view === "selection"
        ? (project.nodes as Array<{ id: string }>).map(node => String(node.id))
        : nodeIds;
      return void res.json({ ok: true, project: projection !== undefined || connections !== undefined ? summarizeCanvasState(project, input) : project });
    }
    if (req.query.view === "index") {
      const rawRevision = req.query.ifRevision;
      const ifRevision = typeof rawRevision === "string" && /^\d+$/.test(rawRevision) ? Number(rawRevision) : undefined;
      if (rawRevision !== undefined && (ifRevision === undefined || !Number.isSafeInteger(ifRevision)))
        return void res.status(400).json({ ok: false, error: "ifRevision 必须是非负整数" });
      const project = db.getCanvasProjectIndex(req.params.id, ifRevision);
      if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
      return void res.json({ ok: true, project });
    }
    const project =
      req.query.summary === "true"
        ? db.listCanvasProjectSummaries({ id: req.params.id })[0]
        : db.getCanvasProject(req.params.id);
    if (!project)
      return void res.status(404).json({ ok: false, error: "画布不存在" });
    res.json({ ok: true, project });
  });
  app.get("/canvas/projects/:id/h3-context", (req, res) => {
    const nodeId = String(req.query.nodeId || "");
    if (!nodeId) return void res.status(400).json({ ok: false, error: "nodeId 必填" });
    let sourceNodeIds: string[] = [], assetIds: string[] = [], segmentIds: string[] | undefined;
    try {
      const parseIds = (value: unknown) => {
        const parsed = JSON.parse(typeof value === "string" ? value : "[]");
        if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string")) throw new Error("must be string array");
        return parsed as string[];
      };
      sourceNodeIds = parseIds(req.query.sourceNodeIds);
      assetIds = parseIds(req.query.assetIds);
      if (req.query.segmentIds !== undefined) segmentIds = parseIds(req.query.segmentIds);
    } catch { return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "sourceNodeIds 和 assetIds 必须是字符串数组 JSON" }); }
    if (req.query.savedOnly !== undefined && req.query.savedOnly !== "true" && req.query.savedOnly !== "false") return void res.status(400).json({ ok: false, error: "savedOnly 必须为 true/false" });
    const project = db.getCanvasProjectH3Context(req.params.id, nodeId, typeof req.query.segmentId === "string" ? req.query.segmentId : undefined, { sourceNodeIds, assetIds, segmentIds, savedOnly: req.query.savedOnly === "true" });
    if (!project || !Array.isArray(project.nodes) || !project.nodes.length) return void res.status(404).json({ ok: false, error: "H3 节点不存在" });
    // 分镜格是制作稿 shot.keyframes 的派生视图：读取时现算，画布上存的那份不作为权威。
    const derived = withDerivedStoryboardTracks(db, req.params.id, project);
    res.json({ ok: true, ...(derived.changed.length ? { derivedStoryboardSegments: derived.changed } : {}), project: derived.project });
  });
  app.get("/canvas/projects/:id/storyboard-track", (req, res) => {
    const nodeId = typeof req.query.nodeId === "string" && req.query.nodeId ? req.query.nodeId : undefined;
    const project = db.getCanvasProject(req.params.id);
    if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
    const scoped = { ...project, nodes: (project.nodes as Array<Record<string, any>> || []).filter(node => !nodeId || String(node.id) === nodeId) };
    const derived = withDerivedStoryboardTracks(db, req.params.id, scoped);
    const tracks: Record<string, unknown> = {};
    for (const node of (derived.project?.nodes as Array<Record<string, any>> || [])) {
      for (const segment of (node.metadata?.segments as Array<Record<string, any>> || [])) {
        if (!derived.changed.includes(String(segment.id || ""))) continue;
        tracks[String(segment.id)] = { storyboardShots: segment.storyboardShots, referenceBindings: segment.referenceBindings, duration: segment.duration };
      }
    }
    res.json({ ok: true, projectId: req.params.id, revision: Number(project.revision || 0), tracks });
  });
  app.get("/canvas/projects/:id/h3-diagnose", (req, res) => {
    const nodeId = typeof req.query.nodeId === "string" && req.query.nodeId ? req.query.nodeId : undefined;
    let nodeIds: string[] | undefined;
    if (typeof req.query.nodeIds === "string" && req.query.nodeIds) {
      try {
        const parsed = JSON.parse(req.query.nodeIds);
        if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string")) throw new Error("must be string array");
        nodeIds = parsed as string[];
      } catch { return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "nodeIds 必须是字符串数组 JSON" }); }
    }
    const offset = Number.parseInt(String(req.query.offset ?? "0"), 10);
    const pageSize = Number.parseInt(String(req.query.pageSize ?? "200"), 10);
    try {
      const result = diagnoseH3Clips(stores, {
        projectId: req.params.id, nodeId, nodeIds,
        offset: Number.isFinite(offset) && offset >= 0 ? offset : 0,
        pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 200,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.get("/canvas/projects/:id/h3-node-summary", (req, res) => {
    const nodeId = String(req.query.nodeId || "");
    if (!nodeId) return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "nodeId 必填" });
    const project = db.getCanvasH3NodeSummary(req.params.id, nodeId);
    if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
    res.json({ ok: true, project });
  });
  app.post("/canvas/projects/:id/sync-character-assets", (req, res) => {
    try {
      res.json({ ok: true, ...syncCharacterAssetsForProject(stores, req.params.id) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      res.status(detail.startsWith("画布不存在:") ? 404 : 400).json({ ok: false, error: detail });
    }
  });
  app.get("/canvas/projects/:id/drama", (req, res) => {
    if (!db.getCanvasProject(req.params.id))
      return void res.status(404).json({ ok: false, error: "画布不存在" });
    const episode = db.getDramaEpisodeByCanvasId(req.params.id);
    const drama = stores.canvasFolders.list().find(item => episode ? item.id === episode.dramaId : item.sharedAssetCanvasId === req.params.id) || null;
    res.json({ ok: true, projectId: req.params.id, episode, drama });
  });
  app.get("/canvas/projects/:id/production-context", (req, res) => {
    try { res.json({ ok: true, context: productionCanvasContext(db, req.params.id) }); }
    catch (error) { res.status(404).json({ ok: false, error: String(error) }); }
  });
  app.post("/drama/episodes/:episodeId/canvas/ensure", (req, res) => {
    try { res.json({ ok: true, ...ensureProductionCanvas(db, "episode", req.params.episodeId, events) }); }
    catch (error) { res.status(409).json({ ok: false, error: String(error) }); }
  });
  app.post("/drama/projects/:dramaId/asset-canvas/ensure", (req, res) => {
    try { res.json({ ok: true, ...ensureProductionCanvas(db, "shared-assets", req.params.dramaId, events) }); }
    catch (error) { res.status(409).json({ ok: false, error: String(error) }); }
  });
  app.get("/canvas/projects/:id/changes", (req, res) => {
    try {
      res.json({
        ok: true,
        ...db.readCanvasChanges(req.params.id, Number(req.query.afterRevision)),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res
        .status(message.startsWith("画布不存在:") ? 404 : 400)
        .json({ ok: false, error: message });
    }
  });
  app.get("/canvas/projects/:id/text", (req, res) => {
    try {
      res.json({
        ok: true,
        ...db.getCanvasText(req.params.id, {
          field: req.query.field,
          nodeId: req.query.nodeId,
          segmentId: req.query.segmentId,
          textItemId: req.query.textItemId,
        }),
      });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.get("/canvas/projects/:id/text-suggestions", (req, res) => {
    try {
      res.json({
        ok: true,
        suggestions: db.listCanvasTextSuggestions(
          req.params.id,
          req.query.field
            ? {
                field: req.query.field,
                nodeId: req.query.nodeId,
                segmentId: req.query.segmentId,
                textItemId: req.query.textItemId,
              }
            : undefined,
        ),
      });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.put("/canvas/projects", (_req, res) => {
    res
      .status(410)
      .json({
        ok: false,
        code: "SNAPSHOT_WRITE_REMOVED",
        error:
          "已停用整批画布覆盖；新建使用 POST /canvas/projects，已有画布使用 /canvas/projects/:id/ops",
      });
  });
  app.post("/canvas/projects", (req, res) => {
    const project = req.body as CanvasProject;
    if (!project?.id)
      return void res.status(400).json({ ok: false, error: "project.id 必填" });
    try {
      const result = stores.projects.create(project);
      if (result.created)
        events.publishCanvasSnapshot({
          entityId: result.project.id,
          revision: 0,
          payload: result.project,
        });
      res.status(result.created ? 201 : 200).json({ ok: true, ...result });
    } catch (error) {
      const value = error as Error & {
        code?: string;
        project?: CanvasProject;
        revision?: number;
      };
      res
        .status(value.code === "PROJECT_EXISTS" ? 409 : 400)
        .json({
          ok: false,
          code: value.code,
          error: value.message,
          project: value.project,
          revision: value.revision,
        });
    }
  });
  app.post("/mcp/commands/:operationId/prepare", (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const tool = String(body.tool || ""), targetId = String(body.targetId || "");
    if (!["canvas_apply_ops", "h3_update_clips", "assets_add", "assets_upsert_batch"].includes(tool) || !targetId || !body.request || typeof body.request !== "object" || !body.payload || typeof body.payload !== "object")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "冻结命令参数不完整或工具不支持" });
    try {
      const command = db.prepareMcpCommand({ operationId: String(req.params.operationId), tool, targetId, projectId: typeof body.projectId === "string" ? body.projectId : undefined, request: body.request, payload: body.payload as Record<string, unknown>, receipt: body.receipt && typeof body.receipt === "object" ? body.receipt as Record<string, unknown> : {} });
      res.json({ ok: true, command });
    } catch (error) {
      const value = error as Error & { code?: string };
      res.status(value.code === "OPERATION_ID_REUSED" || value.code === "ASSET_SOURCE_CHANGED" ? 409 : 400).json({ ok: false, code: value.code || "INVALID_INPUT", error: value.message });
    }
  });
  app.get("/mcp/commands/:operationId", (req, res) => {
    res.json({ ok: true, command: db.getMcpCommandReceipt(String(req.params.operationId)) });
  });
  app.post("/mcp/commands/:operationId/check", (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    if (typeof body.tool !== "string" || typeof body.targetId !== "string" || !body.request || typeof body.request !== "object") return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "命令身份参数不完整" });
    try {
      const command = db.getMcpCommandReceipt(String(req.params.operationId), { tool: body.tool, targetId: body.targetId, projectId: typeof body.projectId === "string" ? body.projectId : undefined, request: body.request });
      res.json({ ok: true, command });
    } catch (error) {
      const value = error as Error & { code?: string };
      res.status(value.code === "OPERATION_ID_REUSED" ? 409 : 400).json({ ok: false, code: value.code || "INVALID_INPUT", error: value.message });
    }
  });
  app.get("/canvas/projects/:id/ops/:operationId/receipt", (req, res) => {
    if (db.getCanvasProjectRevision(req.params.id) === null)
      return void res.status(404).json({ ok: false, error: "画布不存在" });
    res.json({ ok: true, ...db.getCanvasOperationReceipt(req.params.id, req.params.operationId) });
  });
  app.post("/canvas/projects/:id/ops", (req, res) => {
    const expectedRevision =
      req.body?.expectedRevision === undefined
        ? undefined
        : Number(req.body.expectedRevision);
    const operations = Array.isArray(req.body?.operations)
      ? (req.body.operations as CanvasOperation[])
      : [];
    const operationId = String(req.body?.operationId || crypto.randomUUID());
    const source = canvasEventSource(req.body?.source);
    if (!operations.length)
      return void res
        .status(400)
        .json({ ok: false, error: "operations 不能为空" });
    try {
      const result = db.applyCanvasProjectOperations(
        req.params.id,
        expectedRevision,
        operations,
        {
          operationId,
          source,
          ...(req.body?.baseRevision !== undefined
            ? { baseRevision: Number(req.body.baseRevision) }
            : {}),
          ...(req.body?.mcpCommand && typeof req.body.mcpCommand === "object"
            ? { mcpCommand: req.body.mcpCommand as { tool: string; targetId: string; request: unknown } }
            : {}),
        },
      );
      res.json({
        ok: true,
        projectId: result.project.id,
        revision: result.revision,
        operationId,
        duplicated: result.duplicated,
        operationResults: result.operationResults,
        operations: result.operations,
        ...(req.query.response === "delta"
          ? { updatedAt: result.project.updatedAt }
          : { project: result.project }),
      });
    } catch (error) {
      const value = error as Error & {
        code?: string;
        project?: CanvasProject;
        revision?: number;
        conflictTargets?: string[];
        committed?: boolean;
        snapshotAvailable?: boolean;
        field?: string;
        nodeId?: string;
        segmentId?: string;
        currentValue?: unknown;
      };
      if (req.body?.mcpCommand && typeof req.body.mcpCommand === "object") db.rejectMcpCommand(operationId, value.code || "MCP_COMMAND_REJECTED", value.message);
      if (
        [
          "REVISION_CONFLICT",
          "FIELD_CONFLICT",
          "OPERATION_ID_REUSED",
          "MCP_COMMAND_MISMATCH",
          "RECEIPT_UNAVAILABLE",
          "TEXT_DOCUMENT_REPLACED",
          "TEXT_CONFLICT",
          "TEXT_SUGGESTION_RESOLVED",
        ].includes(value.code || "")
      )
        return void res
          .status(409)
          .json({
            ok: false,
            code: value.code,
            error: value.message,
            projectId: req.params.id,
            revision: value.revision,
            expectedRevision,
            actualRevision: value.revision,
            project: value.project,
            conflictTargets: value.conflictTargets,
            committed: value.committed,
            snapshotAvailable: value.snapshotAvailable,
          });
      if (value.message.startsWith("画布不存在:"))
        return void res.status(404).json({ ok: false, error: value.message });
      logger.warn("画布增量操作被拒绝", {
        projectId: req.params.id,
        expectedRevision,
        error: value.message || String(error),
        operations: operations.map((operation) => ({
          type: String(operation?.type || ""),
          id: String(
            operation?.id || operation?.nodeId || operation?.assetId || "",
          ),
          segmentId: String(operation?.segmentId || ""),
          // 排查 H3 参考绑定冲突：必须能看到真正提交的 patch/refs 形状。
          patchKeys: operation?.patch ? Object.keys(operation.patch as object) : undefined,
          segmentIdsInMetadata: Array.isArray((operation?.metadata as { segments?: Array<{ id?: unknown }> } | undefined)?.segments)
            ? ((operation?.metadata as { segments?: Array<{ id?: unknown }> }).segments || []).map((segment) => String(segment.id || ""))
            : undefined,
          legacyRefsInPatch: ["refItems", "refs"].filter((key) => key in ((operation?.patch as object) || {})),
          legacyRefsInMetadataSegments: Array.isArray((operation?.metadata as { segments?: Array<Record<string, unknown>> } | undefined)?.segments)
            ? ((operation?.metadata as { segments?: Array<Record<string, unknown>> }).segments || [])
                .flatMap((segment) => ["refItems", "refs"].filter((key) => key in segment).map((key) => `${String(segment.id || "?")}.${key}`))
            : undefined,
          targetNodeIdForText: operation?.target ? { nodeId: String((operation.target as { nodeId?: unknown }).nodeId || ""), segmentId: String((operation.target as { segmentId?: unknown }).segmentId || ""), field: String((operation.target as { field?: unknown }).field || "") } : undefined,
        })),
      });
      // 确定性失败也要可判定：给出稳定 code，字段 CAS 附当前值，调用方一次就能修正或明确放弃。
      res
        .status(400)
        .json({
          ok: false,
          code: value.code || "CANVAS_OPS_REJECTED",
          error: value.message || String(error),
          ...(value.code === "STALE_EXPECTED_FIELD" ? { conflict: { field: value.field, nodeId: value.nodeId, segmentId: value.segmentId, currentValue: value.currentValue } } : {}),
        });
    }
  });
  app.delete("/canvas/projects/:id", (req, res) => {
    try {
    const deleted = stores.projects.delete(req.params.id);
    events.publishCanvasSnapshot({
      entityId: req.params.id,
      payload: { deleted },
    });
    res.json({ ok: true, deleted });
    } catch (error) { res.status(409).json({ ok: false, error: String(error) }); }
  });
  // ── H3 节点历史运行产物（按需取，替代 metadata.materials 字段）──
  app.get("/canvas/projects/:id/nodes/:nodeId/materials", (req, res) => {
    const projectId = req.params.id;
    const nodeId = req.params.nodeId;
    if (!stores.projects.get(projectId))
      return void res
        .status(404)
        .json({ ok: false, error: `画布不存在: ${projectId}` });
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    const segmentId =
      typeof req.query.segmentId === "string" ? req.query.segmentId : undefined;
    const materials = stores.projects.getH3NodeMaterials(
      projectId,
      nodeId,
      limit,
      segmentId,
    );
    res.json({ ok: true, projectId, nodeId, materials });
  });
  app.get("/canvas/folders", (_req, res) => {
    res.json({ ok: true, folders: stores.canvasFolders.list() });
  });
  app.post("/canvas/folders", (req, res) => {
    const folder = req.body as CanvasFolder;
    if (!folder?.id)
      return void res.status(400).json({ ok: false, error: "folder.id 必填" });
    const result = stores.canvasFolders.upsert(folder);
    events.publishCanvasFolder({ entityId: result.id, payload: result });
    res.status(201).json({ ok: true, folder: result });
  });
  app.delete("/canvas/folders/:id", (req, res) => {
    const dramaId = String(req.params.id || "");
    if (db.isDramaProject(dramaId))
      return void res.status(409).json({ ok: false, error: "这是短剧项目，请在短剧制作台中删除" });
    const deleted = stores.canvasFolders.delete(dramaId);
    events.publishCanvasFolder({
      entityId: dramaId,
      payload: { deleted },
    });
    res.json({ ok: true, deleted });
  });
  app.delete("/drama/projects/:dramaId", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    if (!db.isDramaProject(dramaId))
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    const freeCanvasIds: string[] = Array.isArray(req.body?.freeCanvasIds)
      ? [...new Set<string>((req.body.freeCanvasIds as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    const deleteAssets = req.body?.deleteAssets === true;
    const deletedCanvasIds: string[] = [...new Set([...db.listDramaCanvasIds(dramaId), ...freeCanvasIds])];
    const dramaFiles = stores.assets.list({ kind: "drama-file", dramaId });
    // 必须在删剧目之前取快照：drama_projects 行一删，assets.drama_id 就会被外键置空，
    // 之后再按剧目查资产已经查不到了。
    const dramaAssets = deleteAssets ? stores.assets.list({ dramaId }) : [];
    let deleted: number;
    try {
      deleted = db.deleteDramaProject(dramaId, freeCanvasIds);
    } catch (error) {
      return void res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    for (const asset of dramaFiles) {
      const storageKey = typeof asset.data.storageKey === "string" ? asset.data.storageKey : "";
      stores.assets.delete(asset.id);
      if (storageKey) stores.media.delete(storageKey);
    }
    // 资产库条目只在用户明确选择时随剧目清掉；默认保留（失去剧目后归属回落「未归属」）。
    let deletedAssets = 0;
    for (const asset of dramaAssets) {
      if (db.deleteAssetRecord(asset.id) <= 0) continue;
      deletedAssets++;
      events.publish({ type: "asset.updated", entityId: asset.id, payload: { deleted: 1 } });
    }
    for (const canvasId of deletedCanvasIds) events.publishCanvasSnapshot({ entityId: canvasId, payload: { deleted: 1 } });
    events.publishCanvasFolder({ entityId: dramaId, payload: { deleted } });
    res.json({ ok: true, deleted, deletedAssets });
  });
  // ── Drama episodes：剧目 → 分集 → 画布 ───────────────────────────────
  app.get("/drama/projects/:dramaId", (req, res) => {
    const drama = db.listCanvasFolders(String(req.params.dramaId))[0];
    if (!drama?.isDrama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    if (req.query.view === "summary") {
      const description = String(drama.description || ""), outline = String(drama.outline || "");
      return void res.json({ ok: true, drama: {
        id: drama.id, name: drama.name, updatedAt: drama.updatedAt,
        ...(Array.isArray(drama.tags) ? { tags: drama.tags } : {}),
        descriptionPreview: description.slice(0, 240), descriptionLength: description.length,
        outlinePreview: outline.slice(0, 360), outlineLength: outline.length,
      } });
    }
    res.json({ ok: true, drama });
  });
  // 单资产版本记录（只读真值 drama_asset_versions）：按 asset_id 拉历史版本，含 storage_key/来源/快照。
  app.get("/drama/projects/:dramaId/asset-versions", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const assetId = typeof req.query.assetId === "string" ? req.query.assetId.trim() : "";
    const drama = db.listCanvasFolders(dramaId)[0];
    if (!drama?.isDrama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    if (!assetId) return void res.status(400).json({ ok: false, code: "ASSET_ID_REQUIRED", error: "缺少 assetId" });
    res.json({ ok: true, assetId, versions: sharedAssetVersionsForAsset(db, dramaId, assetId) });
  });
  app.get("/drama/projects/:dramaId/episodes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders
      .list()
      .find((item) => item.id === dramaId);
    if (!drama)
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    if (req.query.view === "summary") {
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const pageSize = Math.max(1, Math.min(100, Math.floor(Number(req.query.pageSize) || 20)));
      return void res.json({ ok: true, dramaId, ...db.listDramaEpisodeSummaries(dramaId, page, pageSize) });
    }
    const episodes = db.listDramaEpisodes(dramaId);
    // 制作稿摘要随分集一起给：全剧自动编排据此跳过已有制作稿的老集（迁移剧目没有作业历史）。
    const productions = db.listEpisodeProductionSummaries(dramaId);
    res.json({ ok: true, dramaId, episodes, productions });
  });
  app.get("/dramas/:dramaId/scenes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders.list().find((item) => item.id === dramaId && item.isDrama);
    if (!drama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    const episodeId = typeof req.query.episodeId === "string" ? req.query.episodeId.trim() : "";
    const includeOrphaned = req.query.includeOrphaned === "true";
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const pageSize = Math.max(1, Math.min(100, Math.floor(Number(req.query.pageSize) || 20)));
    const where = ["s.drama_id = ?", ...(!includeOrphaned ? ["s.episode_id IS NOT NULL"] : []), ...(episodeId ? ["s.episode_id = ?"] : [])].join(" AND ");
    const params = [dramaId, ...(episodeId ? [episodeId] : [])];
    const total = Number((db.db.prepare(`SELECT COUNT(*) AS count FROM drama_scene_instances s WHERE ${where}`).get(...params) as { count?: number } | undefined)?.count || 0);
    const rows = db.db.prepare(`SELECT s.id, s.episode_id, s.source_scene_key, s.environment_id, s.scene_order, s.title, s.source_hash, s.status, s.created_at, s.updated_at, c.canvas_id
      FROM drama_scene_instances s LEFT JOIN drama_scene_canvases c ON c.scene_id = s.id
      WHERE ${where} ORDER BY s.scene_order, s.id LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
    const scenes = rows.map((row) => ({
      id: String(row.id), dramaId, episodeId: row.episode_id ?? null, sourceSceneKey: row.source_scene_key,
      environmentId: row.environment_id ?? null, order: Number(row.scene_order || 0), title: row.title,
      sourceHash: row.source_hash, status: row.status, canvasId: row.canvas_id ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
    res.json({ ok: true, dramaId, scenes, page, pageSize, total, nextPage: page * pageSize < total ? page + 1 : null });
  });
  app.get("/drama/scenes/:sceneId", (req, res) => {
    const row = db.db.prepare(`SELECT s.id, s.drama_id, s.episode_id, s.source_scene_key, s.environment_id, s.scene_order, s.title, s.source_hash, s.status, s.created_at, s.updated_at, c.canvas_id
      FROM drama_scene_instances s LEFT JOIN drama_scene_canvases c ON c.scene_id = s.id WHERE s.id = ?`).get(String(req.params.sceneId || "")) as Record<string, unknown> | undefined;
    if (!row) return void res.status(404).json({ ok: false, code: "SCENE_NOT_FOUND", error: "制作场次不存在" });
    const dramaId = String(row.drama_id || "");
    const drama = stores.canvasFolders.list().find((item) => item.id === dramaId && item.isDrama);
    const episodeId = row.episode_id == null ? null : String(row.episode_id);
    const episode = episodeId ? db.getDramaEpisode(episodeId) : null;
    res.json({ ok: true, scene: {
      id: String(row.id), dramaId, dramaName: drama?.name || null, episodeId,
      episodeTitle: episode?.title || null, sourceSceneKey: row.source_scene_key,
      environmentId: row.environment_id ?? null, order: Number(row.scene_order || 0),
      title: row.title, sourceHash: row.source_hash, status: row.status,
      canvasId: row.canvas_id ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
    } });
  });
  app.post("/drama/projects/:dramaId/episodes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders
      .list()
      .find((item) => item.id === dramaId);
    if (!drama)
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    const body = req.body as {
      id?: unknown;
      episodeNumber?: unknown;
      title?: unknown;
      synopsis?: unknown;
      fullPlot?: unknown;
      sourceFormat?: unknown;
      sourceText?: unknown;
      canvasId?: unknown;
    };
    const episodeNumber = Number(body.episodeNumber);
    if (!Number.isInteger(episodeNumber) || episodeNumber < 1)
      return void res
        .status(400)
        .json({ ok: false, error: "episodeNumber 必须是大于等于 1 的整数" });
    const title = String(body.title ?? `第 ${episodeNumber} 集`).trim();
    if ([...title].length > 60)
      return void res.status(400).json({ ok: false, error: "集标题不能超过 60 字" });
    const synopsis = String(body.synopsis ?? "");
    // 影策 AddEpisodeModal 的三种素材类型；未知/空值按 novel 归一（对齐影策 NormalizeSourceFormat）。
    const requestedFormat = String(body.sourceFormat ?? "").trim();
    const sourceFormat = ["novel", "script", "storyboard"].includes(requestedFormat) ? requestedFormat : "novel";
    const sourceText = String(body.sourceText ?? "").replace(/\r\n/g, "\n").trim();
    const sourceChars = [...sourceText.replace(/\s/g, "")].length;
    if (sourceChars > EPISODE_SOURCE_CHARS)
      return void res.status(400).json({ ok: false, error: `本集原文 ${sourceChars} 字，单集不超过 ${EPISODE_SOURCE_CHARS} 字，请拆成多集分别添加` });
    // 原文是本集素材真值；未显式给剧情正文时用原文初始化 fullPlot，让下游拆解直接用得上。
    const fullPlot = body.fullPlot === undefined ? sourceText : String(body.fullPlot);
    const canvasId =
      body.canvasId === undefined ||
      body.canvasId === null ||
      body.canvasId === ""
        ? null
        : String(body.canvasId);
    if (canvasId && !db.getCanvasProject(canvasId))
      return void res
        .status(404)
        .json({ ok: false, error: "绑定的画布不存在" });
    const canvasOwner = canvasId
      ? db.getDramaEpisodeByCanvasId(canvasId)
      : null;
    if (canvasOwner)
      return void res
        .status(409)
        .json({ ok: false, error: `画布已绑定到分集: ${canvasOwner.id}` });
    if (db.getDramaEpisodeByNumber(dramaId, episodeNumber))
      return void res
        .status(409)
        .json({
          ok: false,
          error: `分集编号已存在: ${dramaId}/${episodeNumber}`,
        });
    try {
      // 手工加集不受分集规划门禁：制作台顶部「+ 添加第 N 集」随时可加（影策
      // episode-rail.tsx:123-124），只有底部整行入口在 planning 时禁用。
      // 规划中的章节由 commitGrouping 的游标 CAS 保护，重复集号仍由上面的校验拦住。
      // 批量建集（原剧本页逐集调本路由）会绕过 commitGrouping，导致 source_chapters
      // 从未同步；后续 script 阶段拿不到章节原文。建集时若章节为空，先按真值同步一次。
      if (!db.listSourceChapters(dramaId).length) {
        const plan = (drama as unknown as { productionPlan?: Record<string, unknown> }).productionPlan;
        const sourceScript = String(plan?.sourceScript || "");
        if (sourceScript.trim()) {
          const split = (plan?.sourceSplit && typeof plan.sourceSplit === "object" ? plan.sourceSplit : {}) as Record<string, unknown>;
          db.syncSourceChapters(dramaId, sourceScript, {
            excluded: Array.isArray(split.excluded) ? split.excluded.map(Number) : [],
            maxChars: Number(split.maxChars) || 3000,
          }, String(plan?.episodeMode || "") === "auto" ? "auto" : "chapter");
        }
      }
      const episode = db.upsertDramaEpisode({
        id: typeof body.id === "string" ? body.id : undefined,
        dramaId,
        episodeNumber,
        title,
        synopsis,
        fullPlot,
        sourceFormat,
        sourceText,
        canvasId,
      });
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: episode,
      });
      res.status(201).json({ ok: true, episode });
    } catch (error) {
      res
        .status(409)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.get("/drama/episodes/:episodeId", (req, res) => {
    const view = req.query.view === undefined ? "full" : String(req.query.view);
    if (view !== "summary" && view !== "full")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "view 必须是 summary 或 full" });
    // 网页不传 canvasView，保持整张画布的既有行为；Agent/MCP 显式传 ref 只取引用。
    const canvasView = req.query.canvasView === undefined ? "full" : String(req.query.canvasView);
    if (canvasView !== "ref" && canvasView !== "full")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "canvasView 必须是 ref 或 full" });
    const episode = db.getDramaEpisode(req.params.episodeId);
    if (!episode)
      return void res.status(404).json({ ok: false, error: "分集不存在" });
    // 制作台段卡与画布面板/生成准备读同一份派生视图：分镜关键帧 + 人工排序/启停即时生效，
    // 不再把画布上那份可能停在旧编译的副本当真值。ref 视图没有节点正文，无需派生。
    const readCanvas = episode.canvasId && canvasView === "full"
      ? withDerivedStoryboardTracks(db, episode.canvasId, db.getCanvasProject(episode.canvasId)).project ?? null
      : (episode.canvasId ? db.getCanvasProject(episode.canvasId) : null);
    if (view === "summary") {
      const { fullPlot: _fullPlot, sourceText: _sourceText, ...summary } = episode;
      return void res.json({ ok: true, episode: summary });
    }
    if (req.query.plotChunkBytes !== undefined) {
      const chunkBytes = Number(req.query.plotChunkBytes);
      if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 65536)
        return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "plotChunkBytes 必须为 1 到 65536 之间的整数" });
      const fullPlot = String(episode.fullPlot || ""), bytes = new TextEncoder().encode(fullPlot);
      const sha256 = crypto.createHash("sha256").update(fullPlot, "utf8").digest("hex");
      const selection = JSON.stringify({ episodeId: episode.id, updatedAt: episode.updatedAt, sha256, chunkBytes });
      let offset = 0;
      if (typeof req.query.plotCursor === "string") {
        let cursor: Record<string, unknown>;
        try { cursor = JSON.parse(decodeURIComponent(req.query.plotCursor)); } catch { return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标格式无效" }); }
        if (cursor.selection !== selection) return void res.status(409).json({ ok: false, code: "READ_CURSOR_EXPIRED", error: "分集正文或版本已变化，请重新读取" });
        offset = Number(cursor.offset);
        if (!Number.isSafeInteger(offset) || offset < 0) return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标偏移无效" });
      }
      if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80))
        return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标不是 UTF-8 边界" });
      let end = Math.min(bytes.length, offset + chunkBytes);
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      if (end === offset && offset < bytes.length) return void res.status(400).json({ ok: false, code: "CHUNK_TOO_SMALL", error: "plotChunkBytes 无法容纳下一个字符" });
      const { fullPlot: _fullPlot, ...episodeSummary } = episode;
      const nextCursor = end < bytes.length ? encodeURIComponent(JSON.stringify({ selection, offset: end })) : null;
      return void res.json({ ok: true, episode: episodeSummary, fullPlotChunk: {
        sha256, bytes: bytes.length, offset,
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset, end)), nextCursor,
      }, ...episodeCanvasRead(readCanvas, canvasView) });
    }
    res.json({
      ok: true,
      episode,
      ...episodeCanvasRead(readCanvas, canvasView),
    });
  });
  app.patch("/drama/episodes/:episodeId", async (req, res) => {
    const body = req.body as {
      episodeNumber?: unknown;
      title?: unknown;
      synopsis?: unknown;
      fullPlot?: unknown;
      sourceFormat?: unknown;
      sourceText?: unknown;
      canvasId?: unknown;
    };
    const patch: {
      episodeNumber?: number;
      title?: string;
      synopsis?: string;
      fullPlot?: string;
      sourceFormat?: string;
      sourceText?: string;
      canvasId?: string | null;
    } = {};
    if (body.episodeNumber !== undefined) {
      const value = Number(body.episodeNumber);
      if (!Number.isInteger(value) || value < 1)
        return void res
          .status(400)
          .json({ ok: false, error: "episodeNumber 必须是大于等于 1 的整数" });
      patch.episodeNumber = value;
    }
    const oldTitle = db.getDramaEpisode(req.params.episodeId)?.title || "";
    if (body.title !== undefined) patch.title = String(body.title).trim();
    if (body.synopsis !== undefined) patch.synopsis = String(body.synopsis);
    if (body.fullPlot !== undefined) patch.fullPlot = String(body.fullPlot);
    if (body.sourceFormat !== undefined) {
      const requested = String(body.sourceFormat).trim();
      patch.sourceFormat = ["novel", "script", "storyboard"].includes(requested) ? requested : "novel";
    }
    if (body.sourceText !== undefined) {
      const text = String(body.sourceText).replace(/\r\n/g, "\n").trim();
      const chars = [...text.replace(/\s/g, "")].length;
      if (chars > EPISODE_SOURCE_CHARS)
        return void res.status(400).json({ ok: false, error: `本集原文 ${chars} 字，单集不超过 ${EPISODE_SOURCE_CHARS} 字` });
      patch.sourceText = text;
    }
    if (body.canvasId !== undefined)
      patch.canvasId =
        body.canvasId === null || body.canvasId === ""
          ? null
          : String(body.canvasId);
    if (patch.canvasId && !db.getCanvasProject(patch.canvasId))
      return void res
        .status(404)
        .json({ ok: false, error: "绑定的画布不存在" });
    try {
      const episode = db.updateDramaEpisode(req.params.episodeId, patch);
      if (!episode)
        return void res.status(404).json({ ok: false, error: "分集不存在" });
      if (deps.renameEpisodeTitle && patch.title && patch.title !== oldTitle)
        await deps.renameEpisodeTitle(episode.id, oldTitle, patch.title);
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: episode,
      });
      res.json({
        ok: true,
        episode,
        canvas: episode.canvasId ? db.getCanvasProject(episode.canvasId) : null,
      });
    } catch (error) {
      res
        .status(409)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  // 成片真列写入：与制作稿 director.workflow.finalResource 双写（pipeline render / stale / 字幕）。
  app.post("/drama/episodes/:episodeId/final-resource", (req, res) => {
    const body = req.body as { storageKey?: unknown; stale?: unknown; subtitleSrt?: unknown };
    const patch: { storageKey?: string; stale?: boolean; subtitleSrt?: string } = {};
    if (body.storageKey !== undefined) patch.storageKey = String(body.storageKey);
    if (body.stale !== undefined) patch.stale = Boolean(body.stale);
    if (body.subtitleSrt !== undefined) patch.subtitleSrt = String(body.subtitleSrt);
    if (!db.getDramaEpisode(req.params.episodeId))
      return void res.status(404).json({ ok: false, error: "分集不存在" });
    try {
      db.setEpisodeFinalResource(req.params.episodeId, patch);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.delete("/drama/episodes/:episodeId", (req, res) => {
    const episode = db.getDramaEpisode(req.params.episodeId);
    // 兼容旧行为：不存在的集仍回 deleted=0，不引入新的 404 分支。
    if (!episode) return void res.json({ ok: true, deleted: 0 });
    const guard = db.dramaEpisodeDeleteGuard(episode);
    const compact = (value: unknown) => String(value ?? "").replace(/\s+/g, "");
    const supplied = req.body?.confirmText ?? req.query?.confirmText;
    if (guard.required && compact(supplied) !== compact(guard.confirmText)) {
      return void res.status(409).json({
        ok: false,
        code: "EPISODE_CONFIRM_REQUIRED",
        reason: "episodeConfirmRequired",
        error: `第 ${episode.episodeNumber} 集${guard.reasons.join("、")}，删除后视频、成片与历史版本无法恢复；请输入“${guard.confirmText}”确认删除`,
        confirmText: guard.confirmText,
        episodeId: episode.id,
        episodeNumber: episode.episodeNumber,
        details: {
          confirmText: guard.confirmText,
          reasons: guard.reasons,
          stats: guard.stats,
          episodeId: episode.id,
          episodeNumber: episode.episodeNumber,
        },
      });
    }
    const deleted = db.deleteDramaEpisode(episode.id);
    if (deleted)
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: { deleted },
      });
    res.json({ ok: true, deleted });
  });
  // ── Image split: auto-detect 切分线宽度 ───────────────────────────────
  app.post("/canvas/image-split/detect-line-inset", async (req, res) => {
    const body = req.body as {
      dataUrl?: string;
      rows?: number;
      columns?: number;
      horizontalLines?: number[];
      verticalLines?: number[];
    };
    if (!body.dataUrl)
      return void res
        .status(400)
        .json({ ok: false, error: "需要提供 dataUrl" });
    if (typeof body.rows !== "number" || typeof body.columns !== "number") {
      return void res
        .status(400)
        .json({ ok: false, error: "rows / columns 必填" });
    }
    const match = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(
      String(body.dataUrl),
    );
    if (!match)
      return void res
        .status(400)
        .json({ ok: false, error: "dataUrl 必须是 base64 data URL" });
    const buffer = Buffer.from(match[1], "base64");
    const params: DetectLineInsetParams = {
      rows: Math.max(1, Math.floor(body.rows)),
      columns: Math.max(1, Math.floor(body.columns)),
      horizontalLines: Array.isArray(body.horizontalLines)
        ? body.horizontalLines
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n))
        : undefined,
      verticalLines: Array.isArray(body.verticalLines)
        ? body.verticalLines
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n))
        : undefined,
    };
    try {
      const result = await detectLineInset(buffer, params);
      res.json({ ok: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ ok: false, error: message });
    }
  });
  app.get("/canvas/projects/:id/diagnostics", (req, res) => {
    const project = stores.projects.get(req.params.id);
    if (!project)
      return void res
        .status(404)
        .json({ ok: false, error: `画布不存在: ${req.params.id}` });
    res.json({
      ok: true,
      projectId: project.id,
      revision: Number(project.revision || 0),
      issues: diagnoseCanvasProject(project, stores),
    });
  });

  // ── Assets ───────────────────────────────────────────────────────────
  app.get("/canvas/assets", (req, res) => {
    if (req.query.view === "summary") {
      return void res.json({ ok: true, ...db.listAssetsPage({ kind: req.query.kind as string | undefined, keyword: req.query.keyword as string | undefined, page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 20 }) });
    }
    const kind = req.query.kind as string | undefined;
    const folderId = req.query.folderId as string | undefined;
    const dramaId = req.query.dramaId as string | undefined;
    res.json({
      ok: true,
      assets: stores.assets.list({ kind, folderId, dramaId }),
      folders: stores.assets.folders(),
    });
  });
  app.get("/canvas/assets/:id", (req, res) => {
    const asset = db.getAsset(String(req.params.id));
    if (!asset) return void res.status(404).json({ ok: false, code: "ASSET_NOT_FOUND", error: "素材不存在" });
    res.json({ ok: true, asset });
  });
  app.post("/canvas/assets/mcp-upsert-batch", (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    if (!Array.isArray(body.assets) || !body.request || typeof body.request !== "object" || typeof body.operationId !== "string" || typeof body.tool !== "string")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "素材命令参数不完整" });
    try {
      const receipt = db.commitMcpAssetCommand({ operationId: body.operationId, tool: body.tool, request: body.request, assets: body.assets as Asset[] });
      const assetIds = Array.isArray(receipt.assetIds) ? receipt.assetIds.map(String) : [];
      if (receipt.replayed === false) for (const id of assetIds) {
        const asset = db.getAsset(id);
        if (asset) events.publish({ type: "asset.updated", entityId: id, payload: redactInlineMedia(asset) });
      }
      res.json(receipt);
    } catch (error) {
      const value = error as Error & { code?: string };
      res.status(value.code === "OPERATION_ID_REUSED" ? 409 : 400).json({ ok: false, code: value.code || "MCP_COMMAND_REJECTED", error: value.message });
    }
  });
  app.put("/canvas/assets", (req, res) => {
    const body = req.body as { assets?: Asset[]; folders?: AssetFolder[] };
    const assets = Array.isArray(body.assets)
      ? body.assets.filter(
          (a): a is Asset =>
            a && typeof a === "object" && !Array.isArray(a) && !!a.id,
        )
      : [];
    const folders = Array.isArray(body.folders)
      ? body.folders.filter(
          (f): f is AssetFolder =>
            f && typeof f === "object" && !Array.isArray(f) && !!f.id,
        )
      : [];
    stores.assets.replaceAll(assets, folders);
    const result = {
      assets: stores.assets.list(),
      folders: stores.assets.folders(),
    };
    events.publish({ type: "asset.updated", payload: result });
    res.json({ ok: true, ...result });
  });
  const assetError = (res: express.Response, error: unknown) => {
    const value = error as Error & { code?: string; consumers?: unknown; conflictTargets?: unknown };
    res.status(value.code === "FIELD_CONFLICT" || value.code === "ASSET_IN_USE" || value.code === "OPERATION_ID_REUSED" ? 409 : 400)
      .json({ ok: false, code: value.code || "INVALID_ASSET", error: value.message, consumers: value.consumers, conflictTargets: value.conflictTargets });
  };
  app.post("/canvas/assets", (req, res) => {
    const { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, ...asset } = req.body;
    if (!asset?.id) return void res.status(400).json({ ok: false, error: "asset.id 必填" });
    try {
      const current = db.getAssetRecord(asset.id);
      if (sourceOf(current) && asset.dramaId !== undefined && asset.dramaId !== current?.dramaId)
        throw new Error("共享资产剧目归属请使用单项编辑入口；拒绝旧资产列表覆盖共享来源");
      const replayed = Boolean(operationId && db.db.prepare("SELECT 1 FROM shared_library_receipts WHERE operation_id=?").get(operationId));
      const result = db.upsertAsset(asset as Asset, { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, request: req.body } as AssetWriteCommand);
      events.publish({ type: "asset.updated", entityId: result.id, payload: result });
      const source = sourceOf(result);
      res.status(201).json({ ok: true, asset: result, operationId, replayed,
        ...(source ? { source, sourceRevision: db.getCanvasProjectRevision(source.sourceProjectId) } : {}) });
    } catch (error) { assetError(res, error); }
  });
  app.patch("/canvas/assets/:id", (req, res) => {
    const current = stores.assets.get(req.params.id);
    if (!current) return void res.status(404).json({ ok: false, error: "asset not found" });
    const { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, ...patch } = req.body;
    try {
      const replayed = Boolean(operationId && db.db.prepare("SELECT 1 FROM shared_library_receipts WHERE operation_id=?").get(operationId));
      const result = db.upsertAsset({ ...current, ...patch, id: current.id }, { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, request: { id: current.id, ...req.body } });
      events.publish({ type: "asset.updated", entityId: result.id, payload: result });
      const source = sourceOf(result);
      res.json({ ok: true, asset: result, operationId, replayed,
        ...(source ? { source, sourceRevision: db.getCanvasProjectRevision(source.sourceProjectId) } : {}) });
    } catch (error) { assetError(res, error); }
  });
  app.delete("/canvas/assets/:id", (req, res) => {
    try {
      const source = sourceOf(db.getAssetRecord(req.params.id));
      if (source && !assetConsumers(db, source).length && (req.query.sourceProjectId !== source.sourceProjectId || req.query.sourceNodeId !== source.sourceNodeId))
        throw Object.assign(new Error("资产已成为共享来源，请刷新资产库后再删除"), { code: "ASSET_SOURCE_CHANGED" });
      const deleted = stores.assets.delete(req.params.id);
      events.publish({ type: "asset.updated", entityId: req.params.id, payload: { deleted } });
      res.json({ ok: true, deleted });
    } catch (error) { assetError(res, error); }
  });

  // ── Asset folders ────────────────────────────────────────────────────
  app.post("/canvas/assets/folders", (req, res) => {
    const folder = req.body as AssetFolder;
    if (!folder?.id)
      return void res.status(400).json({ ok: false, error: "folder.id 必填" });
    const result = stores.assets.upsertFolder(folder);
    events.publish({
      type: "asset.updated",
      entityId: result.id,
      payload: result,
    });
    res.status(201).json({ ok: true, folder: result });
  });
  app.delete("/canvas/assets/folders/:id", (req, res) => {
    const deleted = stores.assets.deleteFolder(req.params.id);
    events.publish({
      type: "asset.updated",
      entityId: req.params.id,
      payload: { deleted },
    });
    res.json({ ok: true, deleted });
  });

  // ── Media ────────────────────────────────────────────────────────────
  /** 上传媒体（JSON 兼容入口；新代码优先使用 /media/upload-binary） */
  app.post("/media/upload", (req, res) => {
    const body = req.body as {
      name?: string;
      dataUrl?: string;
      storageKey?: string;
      width?: number;
      height?: number;
      durationMs?: number;
      category?: "input" | "output" | "library";
    };
    if (!body.dataUrl)
      return void res
        .status(400)
        .json({ ok: false, error: "需要提供 dataUrl（base64 data URL）" });
    try {
      const media = stores.media.storeDataUrl(
        String(body.dataUrl),
        body.name || "media.bin",
        {
          storageKey: body.storageKey,
          category: body.category,
          width: body.width ?? null,
          height: body.height ?? null,
          durationMs: body.durationMs ?? null,
        },
      );
      res.status(201).json({
        ok: true,
        media: {
          storageKey: media.storageKey,
          url: stores.media.url(media),
          mimeType: media.mimeType,
          bytes: media.bytes,
          width: media.width,
          height: media.height,
          durationMs: media.durationMs,
        },
      });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });

  /** 上传媒体二进制，避免工作流和本地素材在浏览器与后台之间转 base64。 */
  app.post(
    "/media/upload-binary",
    express.raw({ type: "*/*", limit: "100mb" }),
    (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const encodedName = String(req.headers["x-media-name"] || "media.bin");
      const name = decodeURIComponent(encodedName);
      const mimeType = String(
        req.headers["content-type"] || "application/octet-stream",
      ).split(";", 1)[0];
      const categoryHeader = String(req.headers["x-media-category"] || "input");
      const category =
        categoryHeader === "output" || categoryHeader === "library"
          ? categoryHeader
          : "input";
      const storageKeyHeader = String(
        req.headers["x-media-storage-key"] || "",
      ).trim();
      if (!body.length)
        return void res.status(400).json({ ok: false, error: "媒体内容为空" });
      try {
        const media = stores.media.store(body, {
          name,
          mimeType,
          category,
          storageKey: storageKeyHeader || undefined,
          width: Number(req.headers["x-media-width"]) || null,
          height: Number(req.headers["x-media-height"]) || null,
          durationMs: Number(req.headers["x-media-duration-ms"]) || null,
        });
        res
          .status(201)
          .json({
            ok: true,
            media: {
              storageKey: media.storageKey,
              url: stores.media.url(media),
              mimeType: media.mimeType,
              bytes: media.bytes,
              width: media.width,
              height: media.height,
              durationMs: media.durationMs,
            },
          });
      } catch (error) {
        res
          .status(400)
          .json({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
      }
    },
  );

  /** 角色声线上传独立入口：超过 0.5 MB 才压缩，原文件保留在媒体库。 */
  app.post(
    "/media/character-voice",
    express.raw({ type: "*/*", limit: "100mb" }),
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const name = decodeURIComponent(String(req.headers["x-media-name"] || "voice.wav"));
      const mimeType = String(req.headers["content-type"] || "application/octet-stream").split(";", 1)[0];
      const durationMs = Number(req.headers["x-media-duration-ms"]) || null;
      if (!body.length) return void res.status(400).json({ ok: false, error: "声线文件为空" });
      try {
        const voice = await prepareCharacterVoiceUpload(body, name, mimeType);
        const original = voice.compressed ? stores.media.store(body, { name, mimeType, category: "library", durationMs }) : null;
        const media = stores.media.store(voice.body, { name: voice.name, mimeType: voice.mimeType, category: "library", durationMs });
        res.status(201).json({ ok: true, media: {
          storageKey: media.storageKey,
          url: stores.media.url(media),
          mimeType: media.mimeType,
          bytes: media.bytes,
          width: media.width,
          height: media.height,
          durationMs: media.durationMs,
          ...(original ? { compression: {
            originalBytes: voice.originalBytes,
            originalStorageKey: original.storageKey,
            thresholdBytes: CHARACTER_VOICE_COMPRESSION_THRESHOLD_BYTES,
          } } : {}),
        } });
      } catch (error) {
        res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  );

  /** 本地图像计算：只读媒体库图片，返回差异/主色，或把裁剪结果写回媒体库。 */
  app.post("/canvas/image-ops", async (req, res) => {
    try {
      res.json(await runImageOps(stores.media, req.body || {}));
    } catch (error) {
      res.status(400).json({
        ok: false,
        code: (error as { code?: string }).code || "IMAGE_OP_FAILED",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  /** 代理读取媒体文件。视频必须支持 Range，浏览器才能按需缓冲和 seek，避免整段读入内存后播放卡顿。 */
  /** 缩略图缓存：资产库卡片只需要几百像素，不能把 2~3 MB 原图当缩略图拉。有界内存缓存，进程重启后按需重建。 */
  const mediaThumbCache = new Map<string, Buffer>();
  const MEDIA_THUMB_CACHE_LIMIT = 256;
  const mediaThumb = async (filePath: string, storageKey: string, width: number): Promise<Buffer> => {
    const cacheKey = `${storageKey}:${width}`;
    const cached = mediaThumbCache.get(cacheKey);
    if (cached) return cached;
    const data = await sharp(filePath, { failOn: "none" })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    if (mediaThumbCache.size >= MEDIA_THUMB_CACHE_LIMIT) {
      const oldest = mediaThumbCache.keys().next().value;
      if (oldest) mediaThumbCache.delete(oldest);
    }
    mediaThumbCache.set(cacheKey, data);
    return data;
  };

  app.get("/media/:storageKey", async (req, res) => {
    const storageKey = decodeURIComponent(req.params.storageKey);
    const media = stores.media.meta(storageKey);
    if (!media)
      return void res.status(404).json({ ok: false, error: "media not found" });
    try {
      const thumbWidth = Number(req.query.w);
      if (
        media.mimeType.startsWith("image/") && media.mimeType !== "image/svg+xml"
        && Number.isFinite(thumbWidth) && thumbWidth >= 16 && thumbWidth <= 1024
      ) {
        try {
          const thumb = await mediaThumb(media.filePath, storageKey, Math.round(thumbWidth));
          res.setHeader("Cache-Control", "private, max-age=86400");
          res.setHeader("Content-Type", "image/webp");
          res.setHeader("Content-Length", String(thumb.length));
          res.end(thumb);
          return;
        } catch {
          // 缩略图失败就回退原图，不能让卡片彻底打不开。
        }
      }
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader("Content-Type", media.mimeType);
      if (media.mimeType === "image/svg+xml") {
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        res.setHeader("X-Content-Type-Options", "nosniff");
      }
      res.setHeader("Accept-Ranges", "bytes");
      const bytes = fs.statSync(media.filePath).size;
      const range = req.headers.range;
      if (!range) {
        res.setHeader("Content-Length", String(bytes));
        fs.createReadStream(media.filePath).pipe(res);
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.setHeader("Content-Range", `bytes */${bytes}`);
        return void res.status(416).end();
      }
      const suffixLength = match[1] ? 0 : Number(match[2]);
      const start = match[1]
        ? Number(match[1])
        : Math.max(0, bytes - suffixLength);
      const end = match[1]
        ? match[2]
          ? Math.min(Number(match[2]), bytes - 1)
          : bytes - 1
        : bytes - 1;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start >= bytes ||
        end < start
      ) {
        res.setHeader("Content-Range", `bytes */${bytes}`);
        return void res.status(416).end();
      }
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${bytes}`);
      res.setHeader("Content-Length", String(end - start + 1));
      fs.createReadStream(media.filePath, { start, end }).pipe(res);
    } catch {
      res.status(404).json({ ok: false, error: "媒体文件丢失" });
    }
  });

  /** 删除媒体文件 */
  app.delete("/media/:storageKey", (req, res) => {
    const storageKey = decodeURIComponent(req.params.storageKey);
    if (!stores.media.meta(storageKey))
      return void res.status(404).json({ ok: false, error: "media not found" });
    res.json({ ok: true, deleted: stores.media.delete(storageKey) });
  });

  // ── runtime media（H3 ref 落地 / 兼容旧 Agent /runtime/media*） ──────
  app.post("/runtime/media", (req, res) => {
    const name = String(req.body?.name || "media.bin");
    const dataUrl = String(req.body?.dataUrl || "");
    const storageKey = req.body?.storageKey
      ? String(req.body.storageKey)
      : undefined;
    try {
      // 复用后端已有的媒体：避免把本就在后端的文件再 base64 下载→重传（H3 串 clip 的
      // previousVideo 即此情形——上一段视频后端刚生成完，前端却原路下载回来再传一次，
      // 体积暴涨触发 413）。传 storageKey 时直接返回本地路径，不再解码 dataUrl。
      if (storageKey) {
        const meta = stores.media.meta(decodeURIComponent(storageKey));
        if (!meta)
          return void res
            .status(404)
            .json({ ok: false, error: `media not found: ${storageKey}` });
        return void res.status(201).json({
          ok: true,
          media: {
            id: meta.storageKey,
            path: meta.filePath,
            name: path.basename(name),
            mimeType: meta.mimeType,
            bytes: meta.bytes,
            url: stores.media.url(meta),
          },
        });
      }
      const media = stores.media.storeDataUrl(dataUrl, name);
      res
        .status(201)
        .json({
          ok: true,
          media: {
            id: media.storageKey,
            path: media.path,
            name: path.basename(name),
            mimeType: media.mimeType,
            bytes: media.bytes,
            url: stores.media.url(media),
          },
        });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.get("/runtime/media-file", (req, res) => {
    try {
      const name = String(req.query.name || req.query.file || "");
      const data = stores.media.readNamed(name);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.type("application/octet-stream").send(data);
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });

  // ── Generation logs ──────────────────────────────────────────────────
  app.get("/plugins/mcp", (_req, res) => {
    res.json({ ok: true, declarations: db.listPluginDeclarations() });
  });
  app.put("/plugins/mcp", (req, res) => {
    const declarations = Array.isArray(req.body?.declarations)
      ? req.body.declarations
      : [];
    const result = db.replacePluginDeclarations(declarations);
    // 声明是完整快照：卸载/移除的插件必须从权威清单删除；清理放在成功 upsert 后。
    if (result.length)
      db.db
        .prepare(
          `DELETE FROM plugin_declarations WHERE id NOT IN (${result.map(() => "?").join(",")})`,
        )
        .run(...result.map((item) => item.id));
    else db.db.prepare("DELETE FROM plugin_declarations").run();
    events.publish({
      type: "plugin.updated",
      payload: { declarations: result },
    });
    res.json({ ok: true, declarations: result });
  });

  app.get("/plugins/installed", (_req, res) => {
    const plugins = db.getSetting("plugins.installed");
    res.json({ ok: true, plugins: Array.isArray(plugins) ? plugins : [] });
  });
  app.put("/plugins/installed", (req, res) => {
    const plugins = Array.isArray(req.body?.plugins)
      ? req.body.plugins.filter(
          (item: unknown) =>
            item && typeof item === "object" && !Array.isArray(item),
        )
      : [];
    db.setSetting("plugins.installed", plugins);
    res.json({ ok: true, plugins });
  });
  app.get("/plugins/storage", (req, res) => {
    const pluginId = String(req.query.pluginId || "").trim();
    const key = String(req.query.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    res.json({
      ok: true,
      value: db.getSetting(`plugin.storage.${pluginId}.${key}`) ?? null,
    });
  });
  app.put("/plugins/storage", (req, res) => {
    const pluginId = String(req.body?.pluginId || "").trim();
    const key = String(req.body?.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    db.setSetting(`plugin.storage.${pluginId}.${key}`, req.body?.value);
    res.json({ ok: true });
  });
  app.delete("/plugins/storage", (req, res) => {
    const pluginId = String(req.query.pluginId || "").trim();
    const key = String(req.query.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    db.db
      .prepare("DELETE FROM runtime_settings WHERE key = ?")
      .run(`plugin.storage.${pluginId}.${key}`);
    res.json({ ok: true });
  });

  /**
   * 批量只返回提示词缓存的元字段（不含 items）。调度器只需这些字段判断哪些源到期，
   * 避免为每个源各发一次 GET /prompts/cache 把整份提示词正文拉回来（实测一次 9 条 ~1.2MB，全部超过 1s）。
   */
  app.get("/prompts/cache/summary", (req, res) => {
    const ids = String(req.query.sourceIds || "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 100);
    const entries: Record<string, Record<string, unknown>> = {};
    for (const id of ids) {
      const cache = db.getSetting(`prompt.cache.${id}`);
      if (!cache || typeof cache !== "object" || Array.isArray(cache)) continue;
      const { items, ...meta } = cache as Record<string, unknown>;
      void items;
      entries[id] = meta;
    }
    res.json({ ok: true, entries });
  });

  app.get("/prompts/cache", (req, res) => {
    const sourceId = String(req.query.sourceId || "").trim();
    if (!sourceId)
      return void res.status(400).json({ ok: false, error: "sourceId 必填" });
    res.json({
      ok: true,
      cache: db.getSetting(`prompt.cache.${sourceId}`) ?? null,
    });
  });
  app.put("/prompts/cache", (req, res) => {
    const sourceId = String(req.body?.sourceId || "").trim();
    const cache = req.body?.cache;
    if (
      !sourceId ||
      !cache ||
      typeof cache !== "object" ||
      Array.isArray(cache)
    )
      return void res
        .status(400)
        .json({ ok: false, error: "sourceId 和有效 cache 必填" });
    db.setSetting(`prompt.cache.${sourceId}`, cache);
    res.json({ ok: true });
  });

  app.get("/generation-logs", (req, res) => {
    const projectId = req.query.projectId as string | undefined;
    // dramaId：按剧目过滤。生成日志只带画布 project_id，所以先把该剧分集画布解析成 projectIds，在存储层做 IN 过滤（不先截断再内存过滤）。
    const dramaId = typeof req.query.dramaId === "string" && req.query.dramaId ? req.query.dramaId : undefined;
    const projectIds = dramaId
      ? db.listDramaEpisodes(dramaId).map((episode) => episode.canvasId).filter((id): id is string => Boolean(id))
      : undefined;
    const nodeId = req.query.nodeId as string | undefined;
    const status = [
      "queued",
      "running",
      "success",
      "failed",
      "cancelled",
    ].includes(req.query.status as string)
      ? (req.query.status as GenerationLogStatus)
      : undefined;
    const limit = Number(req.query.limit || 500);
    const logs = stores.logs.list({
        projectId,
        projectIds: projectIds && projectIds.length ? projectIds : undefined,
        nodeId,
        status,
        limit,
        offset: Number(req.query.offset || 0),
        // summary=true 时下游会丢弃 references/inputCounts/params，让存储层直接跳过这三列的解码
        // （params 是 Brotli 压缩，逐行解压是列表轮询的主要开销）。响应形状不变。
        summary: req.query.summary === "true",
        segmentId:
          typeof req.query.segmentId === "string"
            ? req.query.segmentId
            : undefined,
        runtimeTaskId:
          typeof req.query.runtimeTaskId === "string"
            ? req.query.runtimeTaskId
            : undefined,
        platform:
          typeof req.query.platform === "string"
            ? req.query.platform
            : undefined,
        model:
          typeof req.query.model === "string" ? req.query.model : undefined,
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
      });
    // summary=true：纯展示场景裁掉 params/references/inputCounts 三大列（占响应体约八成，首页网格不读）；
    // prompt/outputs 保留（缩略图与预览需要）。详情弹窗、导出等按 projectId 取列表的路径仍走全量。
    // mediaDuration=true：给每个视频产物 output 补 media_files.duration_ms（成片时长真值）。
    // 只补 output 自身没有 durationMs 的项，且仅在该选项显式开启时查库，避免影响其它调用方。
    const enrichMediaDuration = req.query.mediaDuration === "true";
    const withMediaDuration = (log: GenerationLog): GenerationLog => enrichMediaDuration
        ? { ...log, outputs: Array.isArray(log.outputs) ? log.outputs.map((output) => {
            const storageKey = String(output.storageKey || "");
            if (!storageKey || typeof output.durationMs === "number") return output;
            const media = storageKey ? db.getMediaFile(storageKey) : null;
            return typeof media?.durationMs === "number" ? { ...output, durationMs: media.durationMs } : output;
        }) : log.outputs }
        : log;
    // waitReason：真实排队原因写在 params.waitReason（不新增列）；顶层补一份给队列行直接读，没有就不带字段。
    // 必须在 summary 裁 params 之前提取，否则 summary=true 的列表调用拿不到等待原因。
    const withWaitReason = (log: GenerationLog): GenerationLog => {
      const reason = typeof log.params?.waitReason === "string" ? log.params.waitReason.trim() : "";
      return reason ? { ...log, waitReason: reason } : log;
    };
    const responseLogs = logs
      .map(withWaitReason)
      .map((log) => req.query.summary === "true"
        ? { ...log, references: [], inputCounts: {}, params: {} }
        : log)
      .map(withMediaDuration);
    res.json({ ok: true, logs: responseLogs });
  });
  app.post("/generation-logs", (req, res) => {
    const body = req.body as GenerationLogInput;
    if (!body.projectId || !body.platform || !body.startedAt) {
      return void res
        .status(400)
        .json({ ok: false, error: "projectId、platform、startedAt 为必填项" });
    }
    const log = stores.logs.create(body);
    events.publish({
      type: "generation-log.updated",
      entityId: log.id,
      payload: log,
    });
    res.status(201).json({ ok: true, log });
  });
  app.patch("/generation-logs/:id", (req, res) => {
    try {
      const log = stores.logs.update(req.params.id, req.body);
      events.publish({
        type: "generation-log.updated",
        entityId: log.id,
        payload: log,
      });
      res.json({ ok: true, log });
    } catch (error) {
      res.status(404).json({ ok: false, error: (error as Error).message });
    }
  });
  app.delete("/generation-logs", (req, res) => {
    const options: LogDeleteScope = {};
    if (req.query.id) options.id = String(req.query.id);
    if (req.query.projectId) options.projectId = String(req.query.projectId);
    if (req.query.nodeId) options.nodeId = String(req.query.nodeId);
    if (!options.id && !options.projectId && !options.nodeId) {
      return void res
        .status(400)
        .json({ ok: false, error: "删除日志必须指定范围" });
    }
    res.json({ ok: true, deleted: stores.logs.delete(options) });
  });
  app.delete("/generation-logs/:id", (req, res) => {
    res.json({ ok: true, deleted: stores.logs.delete({ id: req.params.id }) });
  });

  // ── Tasks ────────────────────────────────────────────────────────────
  app.get(CANVAS_TASKS_PATH, (req, res) => {
    if (req.query.modelUsage === "true") {
      return void res.json({ ok: true, modelUsage: stores.tasks.modelUsage() });
    }
    const status =
      typeof req.query.status === "string" ? req.query.status : undefined;
    const kind =
      typeof req.query.kind === "string" ? req.query.kind : undefined;
    const model =
      typeof req.query.model === "string" ? req.query.model : undefined;
    const scope = ["all", "canvas", "image", "video"].includes(
      String(req.query.scope),
    )
      ? (String(req.query.scope) as "all" | "canvas" | "image" | "video")
      : undefined;
    const list = (value: unknown) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    const taskId = typeof req.query.taskId === "string" ? req.query.taskId : "";
    // summary=true：纯展示场景（首页、全局任务按钮）只要标量 + 输出媒体引用，不吐多 MB 的提示词大列。
    // 过滤条件与全量列表共用同一构造器，两条路径行为一致。
    const useSummary = req.query.summary === "true";
    const taskIds = list(req.query.taskIds);
    const tasks = taskId
      ? stores.tasks.get(taskId)
        ? [stores.tasks.get(taskId)!]
        : []
      : taskIds.length
        ? taskIds.flatMap((id) => {
            const task = stores.tasks.get(id);
            return task ? [task] : [];
          })
        : useSummary
          ? stores.tasks.listSummaries({
              status: status as RuntimeTaskStatus | undefined,
              kind,
              model,
              scope,
              projectId:
                typeof req.query.projectId === "string"
                  ? req.query.projectId
                  : undefined,
              nodeIds: list(req.query.nodeIds),
              segmentIds: list(req.query.segmentIds),
              limit: Number(req.query.limit || 500),
              offset: Number(req.query.offset || 0),
            })
          : stores.tasks.list({
          status: status as RuntimeTaskStatus | undefined,
          kind,
          model,
          scope,
          projectId:
            typeof req.query.projectId === "string"
              ? req.query.projectId
              : undefined,
          nodeIds: list(req.query.nodeIds),
          segmentIds: list(req.query.segmentIds),
          limit: Number(req.query.limit || 500),
          offset: Number(req.query.offset || 0),
        });
    res.json({ ok: true, tasks });
  });
  app.get(`${CANVAS_TASK_ROUTE}/status`, (req, res) => {
    const task = stores.tasks.get(req.params.id);
    if (!task)
      return void res.status(404).json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
    res.json({ ok: true, task: { id: task.id, status: task.status } });
  });
  app.get(CANVAS_TASK_ROUTE, async (req, res) => {
    const task = stores.tasks.get(req.params.id);
    if (!task)
      return void res.status(404).json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
    // 影策媒体恢复检查点 json:"-"：对外只透 canRecoverMedia 摘要，不暴露私有 params.mediaRecovery。
    const recovery = publicRecoverySummary(task.params, task.status);
    const publicTask = recovery
      ? { ...task, params: { ...task.params, mediaRecovery: undefined }, canRecoverMedia: recovery.canRecoverMedia, recoveryStage: recovery.stage }
      : task;
    res.json({
      ok: true,
      task: publicTask,
      // 生成态预览帧现取自执行引擎（engine_submitted → /api/tasks/:id），只随任务详情下发。
      preview: await resolveTaskLivePreview(stores, req.params.id),
      events: stores.tasks.events(req.params.id, Number(req.query.after || 0)),
    });
  });
  app.post(`${CANVAS_TASKS_PATH}/:id/h3-confirmation`, (req, res) => {
    if (!deps.resolveH3Confirmation) return void res.status(501).json({ ok: false, error: "H3 confirmation unavailable" });
    const body = req.body as Partial<H3ConfirmationAction> | undefined;
    if (!body || !["confirm", "keep_first_pass", "discard"].includes(String(body.action)) || typeof body.segmentId !== "string" || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0 || (body.postpassParams !== undefined && (!body.postpassParams || typeof body.postpassParams !== "object" || Array.isArray(body.postpassParams))))
      return void res.status(400).json({ ok: false, error: "H3 确认需要 action、segmentId 和 expectedRevision" });
    try {
      const task = deps.resolveH3Confirmation(String(req.params.id), body as H3ConfirmationAction);
      res.json({ ok: true, task });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(message.includes("找不到 H3 父任务") ? 404 : 409).json({ ok: false, error: message });
    }
  });
  app.post(CANVAS_TASKS_PATH, (req, res) => {
    const body = req.body as {
      kind?: string;
      clientTaskId?: string;
      input?: Record<string, unknown>;
      params?: Record<string, unknown>;
    };
    if (!body.kind)
      return void res.status(400).json({ ok: false, error: "kind 必填" });
    if (body.kind === "canvas-h3-run") return void res.status(409).json({ ok: false, error: "H3 父任务只能由编排器创建" });
    const task = body.clientTaskId
      ? stores.tasks.create(
          body.clientTaskId,
          body.kind,
          body.input || {},
          body.params || {},
        )
      : stores.tasks.create(body.kind, body.input || {}, body.params || {});
    events.publish({ type: "task.created", entityId: task.id, payload: task });
    res.status(201).json({ ok: true, task });
  });
  app.patch(CANVAS_TASK_ROUTE, (req, res) => {
    const patch = req.body as {
      status?: RuntimeTaskStatus;
      progress?: number;
      result?: Record<string, unknown> | null;
      error?: string | null;
    };
    try {
      if (stores.tasks.get(req.params.id)?.kind === "canvas-h3-run") return void res.status(409).json({ ok: false, error: "H3 父任务状态只能由编排器更新" });
      const task = stores.tasks.update(req.params.id, patch);
      events.publish({
        type:
          task.status === "succeeded"
            ? "task.completed"
            : task.status === "failed"
              ? "task.failed"
              : "task.updated",
        entityId: task.id,
        payload: task,
      });
      res.json({ ok: true, task });
    } catch (error) {
      res.status(404).json({ ok: false, error: (error as Error).message });
    }
  });
  app.post(canvasTaskActionRoute("cancel"), (req, res) => {
    let current: ReturnType<typeof stores.tasks.get> | undefined;
    try {
      const taskId = String(req.params.id);
      current = stores.tasks.get(taskId);
      if (!current)
        return void res
          .status(404)
          .json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
      const task = deps.cancelTask
        ? deps.cancelTask(current)
        : stores.tasks.cancel(taskId);
      const h3TaskSummary = current.kind === "canvas-h3-run" ? {
        id: task.id,
        kind: task.kind,
        status: task.status,
        projectId: String((task.input as Record<string, unknown> | undefined)?.projectId || ""),
        nodeId: String((task.input as Record<string, unknown> | undefined)?.nodeId || ""),
        segmentId: String((task.input as Record<string, unknown> | undefined)?.segmentId || ""),
        updatedAt: task.updatedAt,
      } : null;
      events.publish({
        type: "task.updated",
        entityId: task.id,
        payload: h3TaskSummary || task,
      });
      res.json({ ok: true, task: h3TaskSummary || task });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 终态任务（succeeded/failed/cancelled）不可取消：409 附带 code+task，
      // 前端据此重新对账并退出生成中，而不是只弹 toast 后原地卡住。
      const terminal = current && ["succeeded", "failed", "cancelled"].includes(String(current.status));
      if (terminal) {
        return void res.status(409).json({ ok: false, error: message, code: "TASK_TERMINAL", task: current });
      }
      res.status(409).json({ ok: false, error: message });
    }
  });
  app.post(canvasTaskActionRoute("reclaim"), async (req, res) => {
    try {
      const taskId = String(req.params.id);
      const current = stores.tasks.get(taskId);
      if (!current) return void res.status(404).json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
      if (!deps.reclaimTask) return void res.status(409).json({ ok: false, error: "回捞执行器未注册", code: "RECLAIM_UNAVAILABLE" });
      const task = await deps.reclaimTask(current);
      events.publish({ type: "task.updated", entityId: task.id, payload: task });
      res.json({ ok: true, task });
    } catch (error) {
      res.status(409).json({ ok: false, error: (error as Error).message });
    }
  });
  app.post(canvasTaskActionRoute("retry"), async (req, res) => {
    try {
      const current = stores.tasks.get(String(req.params.id));
      if (!current)
        return void res
          .status(404)
          .json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
      if (!deps.retryTask)
        return void res
          .status(409)
          .json({
            ok: false,
            error: `任务类型 ${current.kind} 没有注册重试执行器`,
          });
      const task = await deps.retryTask(current);
      events.publish({
        type: "task.created",
        entityId: task.id,
        payload: task,
      });
      res.status(201).json({ ok: true, task, parentTaskId: current.id });
    } catch (error) {
      res
        .status(409)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });

  registerMcpObservabilityRoutes(app, stores.mcpObservability);
  registerMcpExportRoutes(app, stores.projects, deps.snapshotExports);
  registerBackendErrorHandler(app);

  return {
    app: app as Express, stores, events,
    drainHttpConnections() {
      // Responses completing after server.close() also need to release keep-alive.
      drainingConnections = true;
      for (const response of eventStreams) response.end();
      eventStreams.clear();
    },
  };
}

function canvasEventSource(value: unknown): CanvasEventSource {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const allowedKinds = new Set<CanvasEventSource["kind"]>([
    "browser",
    "mcp",
    "agent",
    "task",
    "system",
  ]);
  const kind = allowedKinds.has(source.kind as CanvasEventSource["kind"])
    ? (source.kind as CanvasEventSource["kind"])
    : "system";
  return {
    clientId: String(source.clientId || `${kind}:anonymous`).slice(0, 128),
    kind,
    ...(source.label ? { label: String(source.label).slice(0, 80) } : {}),
  };
}

/** 在调用方挂载额外路由后再次安装，确保挂载路由也返回统一 JSON 错误。 */
export function registerBackendErrorHandler(app: Express) {
  type HttpError = Error & { status?: number };
  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = (error as HttpError).status || 500;
    logger.error(error.message, { stack: error.stack });
    res.status(status).json({ ok: false, error: error.message });
  });
}

import express, { type NextFunction, type Request, type Response, type Express } from "express";
import { gzip } from "node:zlib";
import path from "node:path";
import { sourceOf } from "./canvas/drama-asset-library.js";
import type { ResolvedConfig } from "./config.js";
import type { RuntimeTask } from "./db.js";
import { createLogger } from "./logger.js";
import { createStores } from "./stores/index.js";
import type { Stores } from "./stores/types.js";
import { BackendEventBus, type CanvasEventSource } from "./events.js";
import type { CanvasRealtimeHub } from "./canvas/realtime-hub.js";
import type { H3ConfirmationAction } from "./canvas/h3-runner.js";
import { isLocalConnection, registerConnectionRoutes } from "./server/connection-routes.js";
import { effectiveClientAddress, isLanAuthBypassed } from "./server/lan-access-policy.js";
import { FolderMigrationService } from "./drama/folder-migration.js";
import {FolderProductionOrchestrator} from "./server/folder-orchestrator.js";
import { FolderExecutionService } from "./server/folder-execution-service.js";
import type { CanvasGenerationService } from "./canvas/generation-service.js";
import { registerFolderProjectRoutes } from "./server/folder-project-routes.js";
import { registerLocalModelProxyRoutes } from "./server/local-model-proxy.js";
import { registerMcpObservabilityRoutes } from "./server/mcp-observability-routes.js";
import { registerMcpExportRoutes, type McpSnapshotExports } from "./server/mcp-export-routes.js";
import { safeOperationPath, watchHttpOperation } from "./engine-contract/slow-operation.js";
import { withSlowDiagnostics } from "./engine-contract/slow-operation-diagnostics.js";
import { registerCameraLibraryRoutes } from "./server/camera-library.js";
import { registerAchengSkillsRoutes } from "./server/acheng-skills-routes.js";
import { registerSkillMarketRoutes } from "./server/skill-market-routes.js";
import { registerStyleProfileRoutes } from "./server/style-profile-routes.js";
import { registerDraftSessionHttpRoutes } from "./server/draft-session-http-routes.js";
import { registerSettingsHttpRoutes } from "./server/settings-http-routes.js";
import { registerEventStreamHttpRoutes } from "./server/event-stream-http-routes.js";
import { registerCanvasProjectHttpRoutes } from "./server/canvas-project-http-routes.js";
import { registerDramaManagementHttpRoutes } from "./server/drama-management-http-routes.js";
import { registerCanvasImageHttpRoutes } from "./server/canvas-image-http-routes.js";
import { registerAssetLibraryHttpRoutes } from "./server/asset-library-http-routes.js";
import { registerMediaFileHttpRoutes } from "./server/media-file-http-routes.js";
import { registerPluginStateHttpRoutes } from "./server/plugin-state-http-routes.js";
import { registerPromptCacheHttpRoutes } from "./server/prompt-cache-http-routes.js";
import { registerGenerationLogHttpRoutes } from "./server/generation-log-http-routes.js";
import { registerTaskLifecycleHttpRoutes } from "./server/task-lifecycle-http-routes.js";

const logger = createLogger("backend");

/** startServer 的可选依赖（comfy 路由由 index.ts 单独挂载）。 */
export type ServerDeps = {
  devReloadMiddleware?: import("express").RequestHandler;
  snapshotExports?: McpSnapshotExports;
  /** 可选的 ComfyUI 状态提供者：画布不再直连 8188，健康检查里只做透传展示。 */
  comfy?: { status: () => Promise<unknown> };
  events?: BackendEventBus;
  stores?: Stores;
  cancelTask?: (task: RuntimeTask) => RuntimeTask | Promise<RuntimeTask>;
  folderGeneration?: Pick<CanvasGenerationService,"start">;
  folderConcat?: import("./engine-contract/video-concat.js").VideoConcatBackend;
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
    if (isLanAuthBypassed(clientAddress, config.listenHost, config.requireNetworkToken)) return next();
    // Codex 插件连接本机共享 MCP 时使用 loopback；该豁免只覆盖 MCP 路由，
    // 并同时校验 socket、Host 与 Origin，不能被远端请求或本机代理头伪造。
    if (url === "/mcp" && !config.requireNetworkToken && isLocalConnection(req)) return next();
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
    // A reverse proxy may appear local; deployed Backend instances can require explicit credentials.
    const localDiscoveryAllowed = !config.requireNetworkToken && isLocalConnection(req);
    const clientAddress = effectiveClientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], process.env.INFINITE_CANVAS_DEV_WATCH === "1");
    if (
      !localDiscoveryAllowed &&
      !isLanAuthBypassed(clientAddress, config.listenHost, config.requireNetworkToken) &&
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
  const folderExecution=deps.folderGeneration ? new FolderExecutionService(stores,deps.folderGeneration,deps.reclaimTask) : undefined;
  const stopFolderCapture=folderExecution?.startCaptureWorker();
  const folderProduction=folderExecution&&!config.requireNetworkToken?new FolderProductionOrchestrator(stores,folderExecution):undefined;
  const stopFolderProduction=folderProduction?.startWorker();
  registerFolderProjectRoutes(app, config, folderExecution, new FolderMigrationService(db),undefined,folderProduction,stores,deps.folderConcat);
  registerLocalModelProxyRoutes(app);
  registerCameraLibraryRoutes(app);
  registerAchengSkillsRoutes(app);
  registerSkillMarketRoutes(app);
  registerStyleProfileRoutes(app);
  registerDraftSessionHttpRoutes(app);
  registerSettingsHttpRoutes(app, { stores, events, prepareAiConfig: deps.prepareAiConfig });
  registerEventStreamHttpRoutes(app, { events, comfy: deps.comfy });
  registerCanvasProjectHttpRoutes(app, { db, stores, events, getSelectionRealtime: () => selectionRealtime, logger });
  registerDramaManagementHttpRoutes(app, { db, stores, events, renameEpisodeTitle: deps.renameEpisodeTitle });
  registerCanvasImageHttpRoutes(app, { stores });
  registerAssetLibraryHttpRoutes(app, { db, stores, events });
  registerMediaFileHttpRoutes(app, { stores, events });
  registerPluginStateHttpRoutes(app, { db, events });
  registerPromptCacheHttpRoutes(app, { db });
  registerGenerationLogHttpRoutes(app, { db, stores, events });
  registerTaskLifecycleHttpRoutes(app, { db, stores, events, deps });
  registerMcpObservabilityRoutes(app, stores.mcpObservability);
  registerMcpExportRoutes(app, stores.projects, deps.snapshotExports);
  registerBackendErrorHandler(app);

  return {
    app: app as Express, stores, events,
    drainHttpConnections() {
      // Responses completing after server.close() also need to release keep-alive.
      stopFolderProduction?.();
      stopFolderCapture?.();
      drainingConnections = true;
      for (const response of eventStreams) response.end();
      eventStreams.clear();
    },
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

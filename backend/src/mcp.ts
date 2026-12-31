import { canvasGenerationBatchSchema } from "@basketikun/canvas-agent/generation-contract";
import { GENERATION_API_CONTRACT_VERSION } from "@basketikun/canvas-agent/generation-api";
import { assetLibraryPath, assetLibraryItemPath, assetWriteReceiptPath } from "@basketikun/canvas-agent/asset-library-api";
import { CANVAS_COLLABORATION_API_VERSION, canvasOpsPath, canvasCommandBody } from "@basketikun/canvas-agent/collaboration-api";
import { PIPELINE_API_CONTRACT_VERSION } from "@basketikun/canvas-agent/drama/pipeline-api";
import { MAX_TOOL_OUTPUT_BYTES } from "./mcp-payload-limit.js";
import { runAsAgentWrite } from "./drama/agent-write-scope.js";
import { compileH3Submission } from "./canvas/h3-clip-compilation.js";
import { normalizeTaskMode } from "./canvas/h3-run-input.js";
import { executeDirectorSubagentTool } from "@basketikun/canvas-agent/agent/delegation";
import { productionToolNames, executeProductionTool } from "@basketikun/canvas-agent/drama/production-tools";
import { studioToolNames, studioToolSchemas, studioToolDescriptions, studioToolRequest, studioWriteReceipt, projectStudioImpact, projectStudioStatus, projectLegacyHistory } from "@basketikun/canvas-agent/drama/studio-tools";
import { isH3ProductionNodeForOwner } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { deriveLegacyClipHistory } from "@basketikun/canvas-agent/drama/legacy-history";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { isMcpProfile, isToolInProfile, MCP_PROFILES, type McpProfile } from "@basketikun/canvas-agent/tool-profiles";
import { compactProductionEditSchema, COMPACT_EDIT_DESCRIPTION, compactEditOperationForIssue, isMcpSchemaMode, MCP_SCHEMA_MODES, DEFAULT_MCP_SCHEMA_MODE, type McpSchemaMode } from "@basketikun/canvas-agent/drama/production-edit-disclosure";
import { repairMcpToolArguments } from "@basketikun/canvas-agent/server/mcp-arg-integrity";
import { isTurnaroundAsset, turnaroundAspectIssue, turnaroundLayoutIssues } from "@basketikun/canvas-agent/canvas/turnaround-layout";
import { z } from "zod";
import { productionToolPreflight } from "@basketikun/canvas-agent/drama/production-contract";
import { productionWriteReceipt, productionWorkspaceRequest, productionWorkspaceToolNames, validateProductionContractQuery, assertProductionSourceFields, canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { probeMedia } from "./engine-contract/media-tools.js";
import {
  executeCollaborationTool,
  isCollaborationTool,
} from "@basketikun/canvas-agent/collaboration-tools";
import { CanvasStateOverflowError, canvasStateProjection, summarizeCanvasState, validateCanvasStateInput } from "@basketikun/canvas-agent/state-summary";
import { nanoid } from "nanoid";
import type { Express, Request, Response } from "express";

import { loadConfig, type ResolvedConfig } from "./config.js";
import { redactInlineMedia } from "./engine-contract/redact-inline-media.js";
import {
  PluginMcpRegistry,
  buildPluginMcpContext,
  loadPluginMcpDeclarationsFromBackend,
  type PluginMcpBackend,
} from "@basketikun/canvas-agent/plugin-mcp";
import type { CanvasProject, McpObservabilityEventInput, WorkflowField } from "./db.js";
import {
  toolDescriptions,
  toolInputSchemas,
  toolNames,
  type ToolName,
} from "@basketikun/canvas-agent/schemas";
import {
  buildCanvasToolRequest,
  sanitizeCanvasPrompt,
} from "@basketikun/canvas-agent/operations";
import { createH3NodeMetadata, isH3NodeType, readH3Layout } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";
import { configuredModelCatalog, configuredModelCapabilities, resolveWorkflowForModel, resolveWorkflowBindingForModel } from "@basketikun/canvas-agent/model-workflow";
import type { CanvasImageGenerationInput } from "./canvas/image-dispatcher.js";
import type { CanvasTextGenerationInput } from "./canvas/text-dispatcher.js";
import { splitImageBuffer } from "./canvas/image-split.js";
import { assetDataSchema, describeAssetIssues, normalizeSceneAsset } from "./canvas/asset-contract.js";
import { cropImageBuffer, parseAspectRatio, type CropAnchor } from "./canvas/image-crop.js";
import {
  normalizeImportSources,
  probeImageSize,
  readImportableImage,
} from "./canvas/import-local-image.js";
import {
  effectiveCanvasNodeType,
  resolveCanvasImageReferences,
  resolveCanvasImageReferencesByIds,
  resolveCanvasImageReferenceNode,
} from "./canvas/image-references.js";
import {
  backendComfyUi,
  createBackendClient,
} from "@basketikun/canvas-agent/runtime/comfy-client";
import { createLogger } from "./logger.js";
import { classifyErrorDisposition, taskFailureDisposition } from "./error-taxonomy.js";
import type { McpObservabilityStore } from "./stores/types.js";
import { PreparedH3UpdateFiles } from "./canvas/prepared-h3-update-files.js";
import { observeReadRequest, observeReadResult, observeTaskReadResult, isStaticRead } from "./mcp-read-observation.js";
import { recordStageActivity } from "./drama/stage-activity.js";

type McpProjectSource = "browser" | "session" | "automatic";
type BrowserActiveProjectResolver = () => string | null;
type McpSessionState = {
  profile: McpProfile;
  schemaMode: McpSchemaMode;
  activeProjectId: string | null;
  activeProjectSource: McpProjectSource;
  activeDramaId: string | null;
  activeDramaSource: McpProjectSource;
  clientId: string;
  runtimeInfo?: () => Record<string, unknown>;
};
type BackendMcpInstance = { server: McpServer; registry: PluginMcpRegistry; profile: McpProfile; schemaMode: McpSchemaMode };
type McpEventRecorder = (event: McpObservabilityEventInput) => void | Promise<void>;
const logger = createLogger("mcp-http");
const MCP_CONTRACT_VERSION = 3;

/** Backend 进程外的 MCP stdio 入口：所有业务写入都经由常驻 Backend API。 */
export async function startBackendMcpServer() {
  const config = loadConfig(true);
  const instance = await createBackendMcpInstance(config);
  const declarationSync = setInterval(() => {
    void refreshPluginDeclarations(config, [instance.registry]).catch((error) =>
      console.error("plugin MCP sync failed", error),
    );
  }, 3000);
  declarationSync.unref();
  const transport = new StdioServerTransport();
  transport.onclose = () => clearInterval(declarationSync);
  await instance.server.connect(transport);
}

async function createBackendMcpInstance(
  config: ResolvedConfig,
  recordEvent: McpEventRecorder = (event) => postMcpObservabilityEvent(config, event),
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
  preparedH3Updates: NonNullable<PluginMcpBackend["preparedH3Updates"]> = new PreparedH3UpdateFiles(),
  profile: McpProfile = "full",
  schemaMode: McpSchemaMode = DEFAULT_MCP_SCHEMA_MODE,
  reader?: PluginDeclarationReader,
): Promise<BackendMcpInstance> {
  const state: McpSessionState = {
    profile,
    schemaMode,
    activeProjectId: null,
    activeProjectSource: "browser",
    activeDramaId: null,
    activeDramaSource: "browser",
    clientId: `mcp:${crypto.randomUUID()}`,
  };
  // 插件 MCP（尤其 H3）只通过常驻 Backend API 访问画布、任务、媒体和设置，
  // 不再在 MCP 进程内创建自己的 ComfyUI/SQLite 业务副本。
  const backendApi = createBackendClient(config.url);
  const backendComfy = backendComfyUi(backendApi, () => []);
  const directBackend: PluginMcpBackend = {
    backendUrl: config.url,
    preparedH3Updates,
    get: (path, signal) => backendApi.get(path, signal),
    post: (path, body, signal) => backendApi.post(path, body, signal),
    prepareMcpCommand: (input, signal) => backendApi.prepareMcpCommand(input, signal),
    getMcpCommandReceipt: (operationId, signal) => backendApi.getMcpCommandReceipt(operationId, signal),
    checkMcpCommandReceipt: (operationId, identity, signal) => backendApi.checkMcpCommandReceipt(operationId, identity, signal),
    listCanvasProjects: () => backendApi.listCanvasProjects(),
    getCanvasProject: (projectId) => backendApi.getCanvasProject(projectId),
    getCanvasH3Context: (projectId, nodeId, segmentId, signal, dependencies) => backendApi.getCanvasH3Context(projectId, nodeId, segmentId, signal, dependencies),
    getCanvasH3NodeSummary: (projectId, nodeId, signal) => backendApi.getCanvasH3NodeSummary(projectId, nodeId, signal),
    applyCanvasOperations: (projectId, operations, expectedRevision, operationId, strictRevision, mcpCommand, signal) =>
      applyBackendCanvasOperations(
        config,
        projectId,
        expectedRevision,
        operations,
        state.clientId,
        operationId,
        strictRevision,
        mcpCommand,
        signal,
      ),
    replacePluginDeclarations: (declarations) =>
      backendApi.replacePluginDeclarations(declarations),
    canvasRunGeneration: (input) => backendApi.canvasRunGeneration(input),
    previewH3Generation: (input) => backendApi.previewH3Generation(input),
    getTask: (id) => backendApi.getTask(id),
    listTasks: (options) => backendApi.listTasks(options || {}),
    health: () => backendApi.health(),
    cancelTask: (id, binding) => backendApi.cancelTask(id, binding),
    reclaimTask: (id) => backendApi.reclaimTask(id),
    getH3Defaults: () => backendApi.getH3Defaults(),
    setH3Defaults: (settings) => backendApi.setH3Defaults(settings),
    resetH3Defaults: () => backendApi.resetH3Defaults(),
  };
  const server = new McpServer({
    name: "infinite-canvas-backend",
    version: "0.1.0+mcp3",
  }, { instructions: `此会话工具集为 ${profile}，schema=${schemaMode}。未列出或禁用的工具不在此会话提供；需要完整工具集时使用新的 /mcp?profile=full 连接，需要完整参数声明时传 schema=full。工具集不代替用户授权。${schemaMode === "compact" ? "production_edit 使用精简声明，嵌套参数详情通过 production_get_contract 按需读取，提交仍严格校验；已读同版本合同可复用。" : ""}` });
  const visible = (name: string) => isToolInProfile(profile, name);
  installMcpToolProfile(server, profile);
  installMcpStageActivity(server);
  const context = buildPluginMcpContext(directBackend, backendComfy);
  const registry = new PluginMcpRegistry(server, context, visible);
  // Hash the actual registration catalog, including compatibility and Studio tools
  // which are not in the generic toolNames inventory.
  const registeredSchemas = new Map<string, unknown>();
  let captureStaticSchemas = true;
  const registrationTarget = server as unknown as { registerTool: McpToolRegistration };
  const registerContractTool = registrationTarget.registerTool.bind(server);
  registrationTarget.registerTool = (name, options, handler) => {
    const tool = registerContractTool(name, options, handler);
    if (captureStaticSchemas && visible(name)) {
      const entry = recordOf(options);
      const schema = entry.inputSchema;
      runtime = undefined;
      registeredSchemas.set(name, { name, description: entry.description, schema: schema ? toJsonSchemaCompat(schema && typeof schema === "object" && !("_def" in schema) && !("_zod" in schema) ? z.object(schema as z.ZodRawShape) : schema as z.ZodTypeAny, { strictUnions: true, pipeStrategy: "input" }) : null });
    }
    return tool;
  };
  let runtimeRevision = -1;
  let runtime: Record<string, unknown> | undefined;
  state.runtimeInfo = () => {
    if (runtime && runtimeRevision === registry.contractRevision) return runtime;
    const pluginTools = registry.contractSnapshot().map(plugin => ({ ...plugin, tools: plugin.tools.filter(tool => visible(tool.id)) }));
    const h3 = pluginTools.find(plugin => plugin.id === "minimax-h3");
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify({ schemas: [...registeredSchemas.entries()].sort(([a], [b]) => a.localeCompare(b)), plugins: pluginTools })).digest("hex");
    runtimeRevision = registry.contractRevision;
    return runtime = { serverInstanceId: `${process.pid}:${state.clientId}`, profile, schemaMode, mcpContractVersion: MCP_CONTRACT_VERSION, pipelineApiContractVersion: PIPELINE_API_CONTRACT_VERSION, canvasCollaborationApiVersion: CANVAS_COLLABORATION_API_VERSION, generationApiContractVersion: GENERATION_API_CONTRACT_VERSION, h3PluginVersion: h3?.version || null, toolSchemaHash: fingerprint };
  };
  installMcpToolObservability(server, state, recordEvent, backendApi);
  registerBackendCanvasTools(server, config, backendApi, state, recordEvent, getBrowserActiveProjectId);
  registerDirectComfyTools(server, backendApi);
  registerAgentSessionCompatibilityTools(server, config);
  captureStaticSchemas = false;
  const declarations = await loadPluginDeclarations(config, reader);
  await registry.apply(declarations);
  pluginDeclarationFingerprints.set(registry, crypto.createHash("sha256").update(JSON.stringify(declarations)).digest("hex"));
  return { server, registry, profile, schemaMode };
}

async function refreshPluginDeclarations(
  config: ResolvedConfig,
  registries: PluginMcpRegistry[],
  reader?: PluginDeclarationReader,
) {
  if (!registries.length) return;
  if (pluginDeclarationRefresh) return pluginDeclarationRefresh;
  pluginDeclarationRefresh = (async () => {
    const declarations = await loadPluginDeclarations(config, reader);
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify(declarations)).digest("hex");
    const stale = registries.filter(registry => pluginDeclarationFingerprints.get(registry) !== fingerprint);
    await Promise.all(stale.map((registry) => registry.apply(declarations)));
    for (const registry of stale) pluginDeclarationFingerprints.set(registry, fingerprint);
  })();
  try { await pluginDeclarationRefresh; }
  finally { pluginDeclarationRefresh = null; }
}

let pluginDeclarationRefresh: Promise<void> | null = null;
const pluginDeclarationFingerprints = new WeakMap<PluginMcpRegistry, string>();

/** Backend 进程内可直接读权威声明；进程外 stdio 仍走 HTTP。 */
type PluginDeclarationReader = () => unknown[] | Promise<unknown[]>;

async function loadPluginDeclarations(config: ResolvedConfig, reader?: PluginDeclarationReader) {
  if (reader) return loadPluginMcpDeclarationsFromBackend({ listPluginDeclarations: async () => await reader() });
  return loadPluginMcpDeclarationsFromBackend(createBackendClient(config.url));
}

type HttpMcpSession = {
  instance: BackendMcpInstance;
  transport: StreamableHTTPServerTransport;
  clientInfo: { name: string; version: string } | null;
  userAgent: string;
  closeReason: "client_delete" | "backend_shutdown" | "transport_closed" | "idle_timeout" | "session_limit";
  lastSeenAt: number;
};

/** 会话空闲回收阈值：客户端不主动 DELETE 又不再来请求时，超过该时长关闭，避免会话与其 MCP 实例常驻。 */
const MCP_SESSION_IDLE_MS = Math.max(60_000, Number(process.env.MCP_SESSION_IDLE_MS) || 30 * 60_000);
/** 会话上限：超出后关闭最久未使用的会话，把泄漏压回上限内，避免被撑爆内存。 */
const MCP_SESSION_MAX = Math.max(2, Number(process.env.MCP_SESSION_MAX) || 32);
/** 空闲会话清扫间隔，与空闲阈值解耦，保证泄漏能被及时发现而不是等阈值时长才扫一次。 */
const MCP_SESSION_SWEEP_MS = Math.max(1_000, Number(process.env.MCP_SESSION_SWEEP_MS) || 60_000);
/** 插件声明同步间隔：声明变化是低频事件（装卸插件），不必每 3 秒回源一次。 */
const MCP_DECLARATION_SYNC_MS = Math.max(1_000, Number(process.env.MCP_DECLARATION_SYNC_MS) || 10_000);

/**
 * 在常驻 Backend 进程内提供共享 Streamable HTTP MCP。
 * 客户端各自拥有 MCP 会话和 activeProjectId，但复用同一个 Node 进程、模块缓存与 Backend 生命周期；
 * 未被会话手动锁定时，默认目标来自浏览器实时协作连接当前聚焦的画布。
 */
export function registerBackendMcpHttpRoutes(
  app: Express,
  config: ResolvedConfig,
  observability?: McpObservabilityStore,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
  preparedH3Updates: NonNullable<PluginMcpBackend["preparedH3Updates"]> = new PreparedH3UpdateFiles(),
  reader?: PluginDeclarationReader,
) {
  const sessions = new Map<string, HttpMcpSession>();
  let declarationSync: ReturnType<typeof setInterval> | null = null;

  const stopDeclarationSyncIfIdle = () => {
    if (sessions.size || !declarationSync) return;
    clearInterval(declarationSync);
    declarationSync = null;
  };
  const ensureDeclarationSync = () => {
    if (declarationSync) return;
    declarationSync = setInterval(() => {
      const registries = [...sessions.values()].map(
        ({ instance }) => instance.registry,
      );
      void refreshPluginDeclarations(config, registries, reader).catch((error) =>
        logger.error("插件 MCP 声明同步失败", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, MCP_DECLARATION_SYNC_MS);
    declarationSync.unref();
  };
  const sessionIdOf = (req: Request) => {
    const value = req.headers["mcp-session-id"];
    return typeof value === "string" ? value : "";
  };
  /** 关闭会话不在此处移除，交给 transport.onclose 统一清理并记录关闭原因。 */
  const closeSession = (sessionId: string, reason: HttpMcpSession["closeReason"]) => {
    const session = sessions.get(sessionId);
    if (!session) return false;
    session.closeReason = reason;
    void session.transport.close().catch(() => undefined);
    return true;
  };
  /**
   * 回收空闲会话与超额会话。客户端不主动 DELETE 时靠这里兜底：
   * 否则每个废弃会话都会常驻一个 MCP 实例，并持续参与插件声明同步。
   * 返回本次关闭的会话数。`limit` 仅用于验收与测试覆盖上限路径，产品路径始终用会话上限常量。
   */
  const sweepSessions = (now = Date.now(), limit = MCP_SESSION_MAX) => {
    if (!sessions.size) return 0;
    const closedIds = new Set<string>();
    const ordered = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
    for (const [sessionId, session] of ordered) {
      if (now - session.lastSeenAt < MCP_SESSION_IDLE_MS) continue;
      if (closeSession(sessionId, "idle_timeout")) closedIds.add(sessionId);
    }
    let remaining = sessions.size - closedIds.size;
    for (const [sessionId] of ordered) {
      if (remaining <= limit) break;
      if (closedIds.has(sessionId)) continue;
      if (closeSession(sessionId, "session_limit")) { closedIds.add(sessionId); remaining--; }
    }
    return closedIds.size;
  };
  const sessionSweeper = setInterval(() => {
    const closed = sweepSessions();
    if (closed) logger.info("MCP 回收空闲会话", { closed, sessionCount: sessions.size, max: MCP_SESSION_MAX, idleMs: MCP_SESSION_IDLE_MS });
  }, MCP_SESSION_SWEEP_MS);
  sessionSweeper.unref();
  const checkProfile = (req: Request, res: Response, instance: BackendMcpInstance) => {
    if ((req.query.profile === undefined || req.query.profile === instance.profile) && (req.query.schema === undefined || req.query.schema === instance.schemaMode)) return true;
    res.status(400).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32602, message: `MCP 会话固定为 profile=${instance.profile},schema=${instance.schemaMode}；更换需要新建连接。` } });
    return false;
  };
  const invalidSession = (res: Response, sessionId: string) =>
    res.status(sessionId ? 404 : 400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: sessionId
          ? "Not Found: MCP session is no longer available"
          : "Bad Request: No valid MCP session ID provided",
      },
      id: null,
    });
  const fail = (res: Response, error: unknown) => {
    logger.error("MCP HTTP 请求失败", {
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent)
      res
        .status(500)
        .json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
  };

  app.post("/mcp", async (req, res) => {
    if (req.query.profile !== undefined && !isMcpProfile(req.query.profile)) return void res.status(400).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32602, message: `profile 必须为 ${MCP_PROFILES.join("/")}` } });
    if (req.query.schema !== undefined && !isMcpSchemaMode(req.query.schema)) return void res.status(400).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32602, message: `schema 必须为 ${MCP_SCHEMA_MODES.join("/")}` } });
    const sessionId = sessionIdOf(req);
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing) {
      if (!checkProfile(req, res, existing.instance)) return;
      existing.lastSeenAt = Date.now();
      try {
        await runAsAgentWrite(() => existing.transport.handleRequest(req, res, req.body));
      } catch (error) {
        fail(res, error);
      }
      return;
    }
    if (sessionId || !isInitializeRequest(req.body)) {
      invalidSession(res, sessionId);
      return;
    }

    let instance: BackendMcpInstance | null = null;
    try {
      instance = await createBackendMcpInstance(
        config,
        observability
          ? (event) => {
              observability.record(event);
            }
          : undefined,
        getBrowserActiveProjectId,
        preparedH3Updates,
        (req.query.profile as McpProfile | undefined) ?? "full",
        (req.query.schema as McpSchemaMode | undefined) ?? DEFAULT_MCP_SCHEMA_MODE,
        reader,
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (initializedSessionId) => {
          const clientInfo = recordOf(recordOf(req.body).params).clientInfo;
          const client = recordOf(clientInfo);
          sessions.set(initializedSessionId, {
            instance: instance!,
            transport,
            clientInfo: clientInfo && typeof clientInfo === "object"
              ? { name: String(client.name || ""), version: String(client.version || "") }
              : null,
            userAgent: String(req.get("user-agent") || ""),
            closeReason: "transport_closed",
            lastSeenAt: Date.now(),
          });
          ensureDeclarationSync();
          logger.info("MCP HTTP 会话已连接", {
            sessionId: initializedSessionId,
            sessionCount: sessions.size,
            client: sessions.get(initializedSessionId)?.clientInfo,
            userAgent: sessions.get(initializedSessionId)?.userAgent,
          });
        },
      });
      transport.onclose = () => {
        const closedSessionId = transport.sessionId;
        const closed = closedSessionId ? sessions.get(closedSessionId) : undefined;
        if (closedSessionId) sessions.delete(closedSessionId);
        void closed?.instance.server.close().catch(() => undefined);
        stopDeclarationSyncIfIdle();
        logger.info("MCP HTTP 会话已关闭", {
          sessionId: closedSessionId || null,
          sessionCount: sessions.size,
          reason: closed?.closeReason || "transport_closed",
          client: closed?.clientInfo || null,
          userAgent: closed?.userAgent || null,
        });
      };
      transport.onerror = (error) =>
        logger.warn("MCP HTTP 传输异常", { error: error.message });
      await instance.server.connect(transport);
      await runAsAgentWrite(() => transport.handleRequest(req, res, req.body));
    } catch (error) {
      if (instance) await instance.server.close().catch(() => undefined);
      fail(res, error);
    }
  });

  const handleSessionRequest = async (req: Request, res: Response) => {
    const sessionId = sessionIdOf(req);
    const session = sessions.get(sessionId);
    if (!session) {
      invalidSession(res, sessionId);
      return;
    }
    session.lastSeenAt = Date.now();
    if (!checkProfile(req, res, session.instance)) return;
    try {
      if (req.method === "DELETE") session.closeReason = "client_delete";
      await runAsAgentWrite(() => session.transport.handleRequest(req, res));
      if (req.method === "DELETE" && sessions.get(sessionId) === session)
        session.closeReason = "transport_closed";
    } catch (error) {
      if (req.method === "DELETE" && sessions.get(sessionId) === session)
        session.closeReason = "transport_closed";
      fail(res, error);
    }
  };
  app.get("/mcp", handleSessionRequest);
  app.delete("/mcp", handleSessionRequest);

  return {
    sessionCount: () => sessions.size,
    sweepSessions,
    closeAll: async () => {
      clearInterval(sessionSweeper);
      if (declarationSync) clearInterval(declarationSync);
      declarationSync = null;
      const active = [...sessions.values()];
      await Promise.allSettled(
        active.map(async ({ instance, transport }) => {
          const session = sessions.get(transport.sessionId || "");
          if (session) session.closeReason = "backend_shutdown";
          await transport.close().catch(() => undefined);
          await instance.server.close().catch(() => undefined);
        }),
      );
      sessions.clear();
    },
  };
}

// Backend 是外部 MCP 的执行入口；只有需要当前网页会话的工具才走下方 Agent 兼容转发。
const BACKEND_CANVAS_TOOLS = [
  "canvas_list_projects",
  "canvas_inspect",
  "canvas_get_state",
  "canvas_get_selection",
  "canvas_export_snapshot",
  "canvas_apply_ops",
  "canvas_create_node",
  "canvas_create_config_node",
  "canvas_create_generation_flow",
  "canvas_generate_text",
  "canvas_generate_image",
  "canvas_generate_image_batch",
  "canvas_generate_video",
  "canvas_generate_audio",
  "canvas_update_node",
  "canvas_move_nodes",
  "canvas_resize_node",
  "canvas_delete_nodes",
  "canvas_connect_nodes",
  "canvas_set_generation_references",
  "canvas_select_nodes",
  "canvas_image_input_manifest",
  "canvas_image_ops",
  "canvas_run_generation",
  "canvas_task_status",
  "canvas_task_cancel",
  "canvas_task_reclaim",
  "canvas_task_retry",
  "canvas_generate_video_batch",
  "canvas_wait_tasks",
  "canvas_next",
  "canvas_h3_confirmation",
  "generation_get_status",
  "mcp_observability_report",
  "mcp_get_command_receipt",
  "models_list",
] as ToolName[];
const BACKEND_OWNED_TOOL_NAMES = new Set<string>([
  ...BACKEND_CANVAS_TOOLS,
  ...studioToolNames,
  "assets_list",
  "assets_get",
  "assets_patch",
  "assets_get_write_receipt",
  "assets_add",
  "assets_upsert_batch",
  "canvas_create_project",
  "canvas_delete_project",
  "canvas_set_active_project",
  "drama_set_active_project",
  "canvas_diagnose_project",
  "canvas_fix_diagnostics",
  "drama_create_project",
  "drama_get_project",
  "drama_list_episodes",
  "drama_get_episode",
  "drama_create_episode",
  "drama_update_episode",
  "drama_delete_episode",
  "drama_get_planning",
  "drama_stage_status",
  "asset_spec_get",
  "asset_spec_update",
  "drama_update_planning",
  "production_diagnose_bindings",
  "drama_delete_project",
  "comfyui_status",
  "comfyui_get_task",
  "comfyui_cancel_task",
  "generation_get_status",
  "models_list",
]);

const EXISTING_CANVAS_STATE_TOOLS = new Set<ToolName>([
  "canvas_apply_ops",
  "canvas_create_generation_flow",
  "canvas_generate_text",
  "canvas_generate_image",
  "canvas_generate_video",
  "canvas_generate_audio",
  "canvas_set_generation_references",
  "canvas_update_node",
  "canvas_move_nodes",
  "canvas_resize_node",
  "canvas_delete_nodes",
  "canvas_connect_nodes",
  "canvas_select_nodes",
  "canvas_run_generation",
]);

function resolveMcpProjectId(
  state: McpSessionState,
  rawProjectId: unknown,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
  signal?: AbortSignal,
) {
  const explicit = String(rawProjectId || "").trim();
  if (explicit) return { projectId: explicit, source: "explicit-input" as const };
  if (state.activeProjectSource === "session" && state.activeProjectId)
    return { projectId: state.activeProjectId, source: "session-pinned" as const };
  const browserProjectId = String(getBrowserActiveProjectId?.() || "").trim();
  if (browserProjectId) {
    state.activeProjectId = browserProjectId;
    state.activeProjectSource = "browser";
    return { projectId: browserProjectId, source: "browser-focused" as const };
  }
  if (state.activeProjectSource === "automatic" && state.activeProjectId)
    return { projectId: state.activeProjectId, source: "automatic" as const };
  state.activeProjectId = null;
  state.activeProjectSource = "browser";
  return { projectId: "", source: "none" as const };
}

/** If this MCP session has no explicit or browser-focused target, bind the only canvas. */
async function resolveMcpProjectIdWithUniqueFallback(
  config: ResolvedConfig,
  state: McpSessionState,
  rawProjectId: unknown,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
) {
  const target = resolveMcpProjectId(state, rawProjectId, getBrowserActiveProjectId);
  if (target.projectId && target.source !== "automatic") return target;

  const projects = await fetchCanvasProjects(config, undefined, { summary: true });
  if (projects.length !== 1) {
    if (target.source === "automatic") {
      state.activeProjectId = null;
      state.activeProjectSource = "browser";
    }
    return target.source === "automatic" ? { projectId: "", source: "none" as const } : target;
  }

  state.activeProjectId = projects[0].id;
  state.activeProjectSource = "automatic";
  return { projectId: projects[0].id, source: "automatic" as const };
}

type ActiveDramaResolution = { dramaId: string; source: "session-pinned" | "browser-focused" | "active-canvas" | "none" };

async function resolveMcpDramaId(
  state: McpSessionState,
  backendApi: ReturnType<typeof createBackendClient>,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
): Promise<ActiveDramaResolution> {
  if (state.activeDramaSource === "session" && state.activeDramaId)
    return { dramaId: state.activeDramaId, source: "session-pinned" };

  const canvas = resolveMcpProjectId(state, undefined, getBrowserActiveProjectId);
  if (!canvas.projectId) {
    state.activeDramaId = null;
    return { dramaId: "", source: "none" };
  }
  const response = await backendApi.get<{ context?: { dramaId?: string | null } }>(
    `/canvas/projects/${encodeURIComponent(canvas.projectId)}/production-context`,
  );
  const dramaId = String(response.context?.dramaId || "").trim();
  state.activeDramaId = dramaId || null;
  return {
    dramaId,
    source: dramaId ? canvas.source === "session-pinned" ? "active-canvas" : "browser-focused" : "none",
  };
}

async function executeDirectCanvasTool(
  config: ResolvedConfig,
  backendApi: ReturnType<typeof createBackendClient>,
  state: McpSessionState,
  name: ToolName,
  input: Record<string, unknown>,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
  signal?: AbortSignal,
) {
  if (name === "canvas_image_ops") {
    // 纯本地图像计算：不需要 projectId，也不需要网页会话。
    return backendApi.imageOps(input, signal);
  }
  if (name === "canvas_list_projects") {
    // v7: 画布不再直接归属剧目；按分集过滤用 episodeId。
    const episodeId =
      typeof input.episodeId === "string" && input.episodeId.trim()
        ? input.episodeId.trim()
        : undefined;
    const keyword = String(input.keyword || "")
      .trim()
      .toLowerCase();
    const all = (
      await fetchCanvasProjects(config, episodeId ? { episodeId } : undefined, { summary: true })
    )
      .filter(
        (project) =>
          !keyword ||
          String(project.title || project.name || "")
            .toLowerCase()
            .includes(keyword),
      )
      .map((project) => ({
        id: project.id,
        title: project.title,
        updatedAt: project.updatedAt,
        nodeCount: Number((project as Record<string, unknown>).nodeCount || 0),
        connectionCount: Number((project as Record<string, unknown>).connectionCount || 0),
      }));
    const pageSize = Math.max(1, Math.min(100, Number(input.pageSize || 20)));
    const page = Math.max(1, Number(input.page || 1));
    return {
      projects: all.slice((page - 1) * pageSize, page * pageSize),
      total: all.length,
      page,
      pageSize,
    };
  }
  if (name === "generation_get_status" || name === "canvas_task_status") {
    const taskId = String(input.taskId || "");
    const taskIds = Array.isArray(input.taskIds)
      ? input.taskIds.map(String).filter(Boolean).slice(0, 32)
      : [];
    const target = taskId || taskIds.length ? { projectId: "" } : await resolveMcpProjectIdWithUniqueFallback(config, state, input.projectId, getBrowserActiveProjectId);
    const query = {
      ...input,
      ...(taskIds.length ? { taskIds } : {}),
      ...(!taskId && !taskIds.length && !input.projectId && target.projectId
        ? { projectId: target.projectId }
        : {}),
      ...(name === "canvas_task_status" && input.nodeId
        ? { nodeIds: [String(input.nodeId)] }
        : {}),
      ...(name === "canvas_task_status" ? { scope: "canvas", limit: input.limit ?? 10 } : {}),
    };
    if (name === "canvas_task_status" && !taskId && !taskIds.length && !query.projectId)
      throw new Error("缺少 projectId；请先选择活动画布，或用 taskId / taskIds 精确指定任务");
    const result = await listTasksFromBackend(backendApi, query);
    if (name === "generation_get_status") return result;
    if (taskId && !result.tasks.length) throw new Error(`生成任务不存在：${taskId}`);
    return summarizeCanvasTasks(result.tasks, query);
  }
  if (name === "canvas_generate_video_batch") {
    const body = canvasGenerationBatchSchema.parse(input);
    if (!body.command.idempotencyKey && !body.command.clientTaskId) throw Object.assign(new Error("批量提交必须提供稳定幂等键"), { code: "INVALID_INPUT" });
    return backendApi.canvasRunGenerationBatch(body, signal);
  }
  if (name === "canvas_task_reclaim" || name === "canvas_task_retry") {
    const id = String(input.taskId || "");
    const task = name === "canvas_task_reclaim" ? await backendApi.reclaimTask(id) : await backendApi.retryTask(id);
    return { ok: true, task: toCanvasTask(task) };
  }
  if (name === "canvas_task_cancel") {
    const taskId = String(input.taskId || "");
    if (!taskId) throw Object.assign(new Error("缺少 taskId"), { code: "INVALID_INPUT" });
    const receipt = await backendApi.stopTask(taskId, toolInputSchemas.canvas_task_cancel.parse(input).binding);
    if (receipt.releasedBinding) return { ok: true, releasedBinding: receipt.releasedBinding };
    const task = receipt.task;
    if (!task || task.id !== taskId || task.status !== "cancelled") throw Object.assign(new Error("未取得原任务取消回执"), { code: "TASK_CANCEL_NOT_APPLIED" });
    return {
      ok: true,
      taskId: task.id,
      kind: task.kind,
      status: task.status,
      projectId: task.projectId,
      nodeId: task.nodeId,
      segmentId: task.segmentId,
    };
  }
  if (name === "mcp_observability_report")
    if (input.traceId && (input.from || input.to || input.tool || input.view)) throw Object.assign(new Error("traceId 不能与聚合筛选同时使用"), { code: "INVALID_INPUT" });
    else
    return fetchMcpObservabilityReport(
      config,
      typeof input.traceId === "string" ? input.traceId : undefined,
      input,
    ).then(value => ({ ...recordOf(value), runtime: state.runtimeInfo?.() || { mcpContractVersion: 2 } }));
  if (name === "mcp_get_command_receipt") {
    const result = await backendApi.getMcpCommandReceipt(String(input.operationId || ""));
    const command = recordOf(result.command);
    if (!result.command) return { found: false, status: "not_found" };
    const receipt = recordOf(command.receipt);
    const status = String(command.status || "unknown");
    return {
      found: true,
      status,
      ...(command.status === "rejected" && typeof recordOf(command.error).code === "string"
        ? { errorCode: recordOf(command.error).code }
        : {}),
    };
  }
  if (name === "models_list") {
    const config = await backendApi.getAiConfig();
    const capability = String(input.capability || "");
    const wanted = String(input.model || "").trim();
    // Explicit historical IDs may inspect hidden models; discovery follows the
    // same visibility policy as the Studio selector.
    const models = configuredModelCatalog(config, { capability, includeHidden: Boolean(wanted.includes("::")) });
    const matched = wanted ? models.filter(model => model.id === wanted || model.name === wanted) : models;
    if (wanted && matched.length === 0)
      throw Object.assign(new Error(`找不到模型：${wanted}`), { code: "MODEL_NOT_FOUND", nextAction: { action: "list_models" } });
    if (wanted && matched.length > 1)
      return { total: matched.length, ambiguous: true, models: matched, message: "同名模型属于多个渠道，请使用完整 channelId::name 查询或提交" };
    const page = Math.max(1, Math.floor(Number(input.page || 1)));
    const pageSize = Math.max(1, Math.min(100, Math.floor(Number(input.pageSize || 20))));
    const pageModels = wanted
      ? matched.slice(0, 1)
      : matched.slice((page - 1) * pageSize, page * pageSize);
    const withParams = String(input.detail || "compact") === "params";
    const resolvedPage = pageModels.map((model) => {
      // 同一模型在不同输入场景下可能绑定不同工作流；按 text/单图/多图 依次解析并去重。
      const bindings: { scenario: string; workflow: string }[] = [];
      for (const [referenceCount, scenario] of [[0, "text"], [1, "single image"], [2, "multi image"]] as const) {
        const resolved = resolveWorkflowForModel(config, model.id, referenceCount);
        if (!resolved.ok || !resolved.workflow) continue;
        if (bindings.some((binding) => binding.workflow === resolved.workflow)) continue;
        bindings.push({ scenario, workflow: resolved.workflow });
      }
      const inputScenarios = ([0, 1, 2] as const).map(referenceCount => {
        const route = resolveWorkflowBindingForModel(config, model.id, referenceCount);
        return route.ok ? { scenario: route.scenario, binding: route.binding } :
          { scenario: route.scenario, status: route.reason === "unsupported" ? "unsupported" : "unverified" };
      });
      return { model, bindings, inputScenarios };
    });
    // 仅当前页绑定了本地工作流时才读取一次目录；纯远端模型和空页不需要字段数。
    let fieldCounts: Map<string, number> | null = null;
    if (resolvedPage.some(({ bindings }) => bindings.length > 0)) {
      try {
        const listing = await backendApi.get<{ workflows?: { name?: unknown; fieldCount?: unknown }[] }>("/api/workflows");
        fieldCounts = new Map(
          (Array.isArray(listing?.workflows) ? listing.workflows : []).map((item) => [
            String(item?.name || ""),
            Math.max(0, Number(item?.fieldCount) || 0),
          ]),
        );
      } catch { fieldCounts = null; }
    }
    const fieldCache = new Map<string, ModelParamDefinition[] | null>();
    const loadParams = async (workflow: string): Promise<ModelParamDefinition[] | null> => {
      if (fieldCache.has(workflow)) return fieldCache.get(workflow) ?? null;
      let params: ModelParamDefinition[] | null = null;
      try {
        const detail = await backendApi.get<{ config?: { fields?: WorkflowField[] } }>(
          `/api/workflows/${encodeURIComponent(workflow)}`,
        );
        const fields = Array.isArray(detail?.config?.fields) ? detail.config.fields : [];
        params = summarizeWorkflowFields(fields.filter((field) => field && typeof field.id === "string" && field.id));
      } catch { params = null; }
      fieldCache.set(workflow, params);
      return params;
    };
    const described: Record<string, unknown>[] = [];
    for (const { model, bindings, inputScenarios } of resolvedPage) {
      const primary = bindings[0];
      const paramCount = primary
        ? (fieldCounts?.get(primary.workflow) ?? (withParams ? (await loadParams(primary.workflow))?.length : 0) ?? 0)
        : 0;
      const params = withParams
        ? primary
          ? await loadParams(primary.workflow)
          : null
        : undefined;
      const capabilities = configuredModelCapabilities(config, model.id);
      described.push({
        ...model,
        ...(Object.keys(capabilities).length ? { capabilities, capabilitySource: "configured" } : {}),
        inputScenarios,
        ...(primary?.workflow ? { workflow: primary.workflow, inputScenario: primary.scenario } : {}),
        paramCount,
        ...(bindings.length > 1
          ? { otherWorkflows: bindings.slice(1).map((binding) => ({ scenario: binding.scenario, workflow: binding.workflow })) }
          : {}),
        ...(withParams
          ? params
            ? { params }
            : { params: [], paramsNote: "该模型没有可读的本地工作流参数；直接传通用参数（如 aspectRatio/size/seconds）即可" }
          : {}),
      });
    }
    return {
      total: matched.length,
      page,
      pageSize,
      ...(withParams ? { detail: "params" } : {}),
      models: described,
    };
  }
  if (name === "canvas_generate_image_batch") {
    const projectId = (await resolveMcpProjectIdWithUniqueFallback(config, state, input.projectId, getBrowserActiveProjectId)).projectId;
    if (!projectId) throw new Error("缺少 projectId；请先选择活动画布");
    const items = Array.isArray(input.items)
      ? (input.items as Array<Record<string, unknown>>)
      : [];
    const batchDefaults = recordOf(input.defaults);
    const defaultModel = items.some((item) => !String(item.model || batchDefaults.model || "").trim())
      ? String(
          (
            await applyGenerationDefaults(
              "canvas_generate_image",
              { projectId, ...batchDefaults },
              backendApi,
            )
          ).model || "",
        )
      : undefined;
    const results: Array<Record<string, unknown>> = [];
    const taskIds: string[] = [];
    for (const item of items) {
      try {
        const key = String(item.key || "");
        const { key: _key, ...generationInput } = item;
        const resolvedGenerationInput = await applyGenerationDefaults(
          "canvas_generate_image",
          { projectId, ...batchDefaults, ...generationInput },
          backendApi,
          defaultModel,
        );
        // 生产图像只创建一个智能 config 节点。不要走 canvas_generate_image，
        // 那条兼容路径会额外创建仅承载 prompt 的 text 节点。
        const smartNodeId = `config-smart-${crypto.randomUUID()}`;
        await executeDirectCanvasTool(
          config,
          backendApi,
          state,
          "canvas_create_config_node",
          {
            projectId,
            id: smartNodeId,
            mode: "image",
            autoRun: false,
            ...resolvedGenerationInput,
          },
        );
        const result = (await executeDirectCanvasTool(
          config,
          backendApi,
          state,
          "canvas_run_generation",
          {
            projectId,
            nodeId: smartNodeId,
            mode: "image",
            ...resolvedGenerationInput,
          },
        )) as Record<string, unknown>;
        const directTasks = Array.isArray(result.directTasks)
          ? result.directTasks
              .filter(
                (task): task is Record<string, unknown> =>
                  Boolean(task) && typeof task === "object" && !Array.isArray(task),
              )
              .map((task) => ({
                taskId: String(task.taskId || ""),
                nodeId: String(task.nodeId || ""),
                model: String(task.model || ""),
              }))
          : [];
        for (const task of directTasks) if (task.taskId) taskIds.push(task.taskId);
        results.push({
          key,
          operationId: result.operationId,
          directTasks,
        });
      } catch (error) {
        throw Object.assign(
          error instanceof Error ? error : new Error(String(error)),
          { taskIds: [...new Set(taskIds)], projectId },
        );
      }
    }
    const uniqueTaskIds = [...new Set(taskIds)];
    // 等待统一在 MCP 出口折叠（applyWaitFold）：这里不再自带一份轮询实现，
    // 否则同一批任务会被等两次、回执出现两种形状。
    return {
      ok: true,
      requestId: crypto.randomUUID(),
      projectId,
      count: results.length,
      items: results,
      taskIds: uniqueTaskIds,
      directTasks: results.flatMap((result) =>
        Array.isArray(result.directTasks) ? result.directTasks : [],
      ),
      ...(uniqueTaskIds.length ? { next: waitTasksAction(uniqueTaskIds) } : {}),
    };
  }
  if (name === "canvas_wait_tasks") {
    const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map(String) : [];
    return {
      ok: true,
      ...(await waitForCanvasTasks(backendApi, taskIds, input, signal)),
    };
  }
  if (name === "canvas_h3_confirmation") {
    const task = await backendApi.resolveH3Confirmation(String(input.taskId), {
      action: input.action as "confirm" | "keep_first_pass" | "discard",
      segmentId: String(input.segmentId),
      expectedRevision: Number(input.expectedRevision),
      ...(input.postpassParams ? { postpassParams: input.postpassParams as Record<string, unknown> } : {}),
    });
    return { ok: true, task: toCanvasTask(task) };
  }
  if (name === "canvas_next") {
    const target = await resolveMcpProjectIdWithUniqueFallback(config, state, input.projectId, getBrowserActiveProjectId);
    if (!target.projectId) throw Object.assign(new Error("当前会话没有活动画布；请先选择目标画布，或在 canvas_next 传 projectId"), { code: "PROJECT_SELECTION_REQUIRED" });
    const scope = new URLSearchParams({ view: "mcp-next", nodeId: String(input.nodeId || "") });
    const { project, selectedOutputs } = await backendApi.get<{
      project: Record<string, unknown>; selectedOutputs?: Array<{ nodeId: string; segmentId: string; state: CanvasNextClip["outputState"] }>;
    }>(`/canvas/projects/${encodeURIComponent(target.projectId)}?${scope}`, signal);
    const outputs = new Map((selectedOutputs || []).map(row => [JSON.stringify([row.nodeId, row.segmentId]), row.state]));
    return buildCanvasNext(project, outputs, input, backendApi, signal);
  }
  if (name === "canvas_inspect")
    return inspectCanvasContext(config, backendApi, state, input, getBrowserActiveProjectId);
  const projectId = (await resolveMcpProjectIdWithUniqueFallback(config, state, input.projectId, getBrowserActiveProjectId)).projectId;
  const mcpCommandIdentity = name === "canvas_apply_ops" ? {
    tool: "canvas_apply_ops",
    targetId: projectId,
    projectId,
    request: Object.fromEntries(Object.entries(input).filter(([key]) => key !== "operationId")),
  } : undefined;
  const mcpOperationId = name === "canvas_apply_ops" ? String(input.operationId || "") : "";
  let existingMcpCommand: Record<string, unknown> | undefined;
  if (mcpCommandIdentity) {
    if (!projectId || !mcpOperationId) throw Object.assign(new Error("canvas_apply_ops 必须指定 projectId 和稳定 operationId"), { code: "INVALID_INPUT" });
    const result = await backendApi.checkMcpCommandReceipt(mcpOperationId, mcpCommandIdentity);
    existingMcpCommand = result.command || undefined;
    if (existingMcpCommand?.status === "committed") return { ...recordOf(existingMcpCommand.receipt), replayed: true };
    if (existingMcpCommand?.status === "rejected") throw Object.assign(new Error(String(recordOf(existingMcpCommand.error).message || "命令已拒绝")), { code: String(recordOf(existingMcpCommand.error).code || "MCP_COMMAND_REJECTED") });
    const frozenOps = recordOf(existingMcpCommand?.payload).operations;
    if (existingMcpCommand?.status === "prepared" && Array.isArray(frozenOps) && !frozenOps.some(op => recordOf(op).type === "run_generation")) {
      const payload = recordOf(existingMcpCommand.payload);
      const applied = await applyBackendCanvasOperations(config, projectId, Number(payload.baseRevision), frozenOps as Array<Record<string, unknown>>, state.clientId, mcpOperationId, false, mcpCommandIdentity);
      const command = await backendApi.getMcpCommandReceipt(mcpOperationId);
      return { ...recordOf(command.command?.receipt), replayed: applied.duplicated === true };
    }
  }
  if (name === "canvas_get_state") {
    validateCanvasStateInput(input);
    const projection = canvasStateProjection(input);
    const nodeIds = Array.isArray(input.nodeIds) ? input.nodeIds.map(String) : undefined;
    const project = nodeIds || input.view === "graph"
      ? nodeIds ? await fetchCanvasProjectNodes(config, projectId, nodeIds, { ...input, projection }) : await fetchCanvasProjectById(config, projectId || await onlyCanvasProjectId(config), `&view=mcp-graph&nodeOffset=${Number(input.nodeOffset ?? 0)}&nodeLimit=${Number(input.nodeLimit ?? 100)}`)
      : await fetchCanvasProjectIndex(config, projectId, input.ifRevision as number | undefined);
    if (!nodeIds && input.view === "graph" && (project as Record<string, unknown>).readView === "mcp-graph") {
      const { readView: _, ...page } = project as Record<string, unknown>;
      return page;
    }
    // Older remote Backends may ignore additive query parameters. Never expose their full snapshot as a lightweight view.
    return projection !== undefined && (project as Record<string, unknown>).projection === projection
      ? project : compactProjectSummary(project as Record<string, unknown>, input);
  }
  if (name === "canvas_get_selection") {
    const project = await fetchCanvasProjectSelection(config, projectId, "nodes");
    const nodes = nodesOf(project as Record<string, unknown>);
    if (input.view === "full") return { nodes };
    const selected = nodes.map((node) => ({
      id: String(node.id || ""),
      type: String(node.type || ""),
      ...(typeof node.title === "string" ? { title: node.title.slice(0, 240), ...(node.title.length > 240 ? { titleTruncated: true, titleLength: node.title.length } : {}) } : {}),
    }));
    return { nodeCount: selected.length, nodes: selected, nextRead: selected.length ? {
      tool: "canvas_get_state", input: { projectId, nodeIds: selected.map((node) => node.id) },
    } : undefined };
  }
  if (name === "canvas_export_snapshot") {
    return backendApi.post(`/canvas/projects/${encodeURIComponent(projectId)}/mcp-export`, {});
  }
  const project = await fetchCurrentCanvasProject(config, projectId);
  const projectState = project as Record<string, unknown>;
  if (name === "canvas_image_input_manifest")
    return buildCanvasImageInputManifest(project, input);
  const generationInput = await applyGenerationDefaults(name, input, backendApi);
  const toolInput =
    name === "canvas_create_node"
      ? await applyNodeFactoryDefaults(generationInput, backendApi)
      : generationInput;
  preflightExistingCanvasState(name, toolInput, projectState);
  if (name === "canvas_run_generation") {
    const node = nodesOf(projectState).find((item) => String(item.id || "") === String(toolInput.nodeId || ""));
    const mode = String(toolInput.mode || recordOf(node?.metadata).generationMode || (node?.type === "image" ? "image" : ""));
    if (mode === "image") {
      const manifest = buildCanvasImageInputManifest(project, toolInput);
      if (manifest.issues.length) throw new Error(`图片参考预检失败：${manifest.issues.join("；")}`);
      const expectedHash = String(toolInput.expectedReferenceManifestHash || "");
      if (expectedHash && expectedHash !== manifest.manifestHash) throw new Error("图片参考输入已变化；请重新读取 canvas_image_input_manifest");
      // 角色设定图按导演大师的资产卡排版硬性检查：正脸近景＋正面／侧面／背面全身，横版。
      const nodeMeta = recordOf(node?.metadata);
      const promptText = String(toolInput.prompt ?? nodeMeta.prompt ?? "");
      if (isTurnaroundAsset(`${String(node?.title || "")} ${String(nodeMeta.role || "")} ${promptText}`)) {
        const missing = turnaroundLayoutIssues(promptText || String(node?.title || ""));
        if (missing.length) throw new Error(`角色四视图不合技能规范：缺 ${missing.join("、")}。按 .agents/runtime/acheng-director/references/60-assets-and-keyframes.md，四视图要 2×2、等宽双列、顶行占 1/3 高：「正面脸及肩部」「右侧脸及肩部」；底行占 2/3：「无头正面全身」「完整背面全身」；双手空手下垂，先补提示词再提交。`);
        const params = recordOf(toolInput.params);
        const aspectIssue = turnaroundAspectIssue(Number(params.width || 0), Number(params.height || 0));
        if (aspectIssue) throw new Error(aspectIssue);
      }
    }
  }
  const request = buildCanvasToolRequest(name, toolInput, {
    nodes: nodesOf(projectState) as never,
    connections: connectionsOf(projectState) as never,
  });
  const rawOps = Array.isArray(request.input.ops)
    ? (request.input.ops as Array<Record<string, unknown>>)
    : [];
  let ops = await Promise.all(
    rawOps.map(async (op) =>
      op.type === "add_node" && isH3NodeType(op.nodeType)
        ? await applyNodeFactoryDefaults(op, backendApi)
        : op,
    ),
  );
  // 本次运行的参数就是前端设置面板应该显示的值：同步进节点 metadata.comfyParams，
  // 否则面板读不到 MCP 传的覆盖值，会一直显示工作流默认值（如 denoise 0.8）。
  ops = attachGenerationParamsToNodes(ops, nodesOf(projectState));
  if (mcpCommandIdentity) {
    ops = ops.map((op, index) => op.type === "run_generation" && !op.idempotencyKey
      ? { ...op, idempotencyKey: `${mcpOperationId}:${index}` }
      : op);
  }
  let operationResponse: Awaited<ReturnType<typeof applyBackendCanvasOperations>>;
  if (mcpCommandIdentity) {
    const command = existingMcpCommand?.status === "prepared"
      ? existingMcpCommand
      : await backendApi.prepareMcpCommand({
          operationId: mcpOperationId,
          ...mcpCommandIdentity,
          payload: { operations: ops, baseRevision: Number(input.expectedRevision) },
          receipt: { projectId, affectedNodeIds: affectedNodeIds(ops), taskIds: ops.filter(op => op.type === "run_generation").map(op => String(op.idempotencyKey || "")), operationTypes: [...new Set(ops.map(op => String(op.type || "unknown")))] },
        });
    const payload = recordOf(command.payload);
    const frozenOps = Array.isArray(payload.operations) ? payload.operations as Array<Record<string, unknown>> : ops;
    ops = frozenOps;
    operationResponse = await applyBackendCanvasOperations(config, project.id, Number(payload.baseRevision ?? input.expectedRevision), frozenOps, state.clientId, mcpOperationId, false, mcpCommandIdentity);
    if (!frozenOps.some(op => op.type === "run_generation")) {
      const committed = await backendApi.getMcpCommandReceipt(mcpOperationId);
      return { ...recordOf(committed.command?.receipt), replayed: operationResponse.duplicated === true };
    }
  } else {
    operationResponse = await applyBackendCanvasOperations(config, project.id, Number(project.revision || 0), ops, state.clientId);
  }
  const operationResults = operationResponse.operationResults;
  const saved = operationResponse.project;
  const directTasks: Array<{ taskId: string; nodeId: string; model: string }> =
    [];
  let withLoadingState = saved;
  const canBatchSubmitIndependentImages =
    ops.length > 1 &&
    ops.every((op) => op.type === "run_generation" && String(op.mode || "image") === "image") &&
    new Set(ops.map((op) => String(op.nodeId || ""))).size === ops.length;
  for (const op of ops) {
    if (op.type !== "run_generation") continue;
    const currentState = withLoadingState as Record<string, unknown>;
    const source = nodesOf(currentState).find(
      (node) => String(node.id) === String(op.nodeId),
    );
    if (!source) continue;
    const sourceMetadata = recordOf(source.metadata);
    const sourceId = String(source.id);
    const mode = String(op.mode || "image");
    if (mode === "text") {
      const selectedModel = String(sourceMetadata.model || "").trim();
      if (!selectedModel) throw new Error(`节点 ${sourceId} 未配置文本模型`);
      const textRequest = buildCanvasTextRequest(
        source,
        currentState,
        op,
        selectedModel,
      );
      const task = await backendApi.canvasRunGeneration({
        ...textRequest,
        mode: "text",
      });
      if (!canBatchSubmitIndependentImages)
        withLoadingState = await fetchCurrentCanvasProject(config, project.id);
      directTasks.push({
        taskId: task.taskId,
        nodeId: sourceId,
        model: selectedModel,
      });
    } else if (mode === "image") {
      const selectedModel = String(sourceMetadata.model || "").trim();
      if (!selectedModel) throw new Error(`节点 ${sourceId} 未配置图片模型`);
      const imageRequest = buildCanvasImageRequest(
        source,
        currentState,
        op,
        selectedModel,
      );
      const task = await backendApi.canvasRunGeneration({
        ...imageRequest,
        mode: "image",
      });
      if (!canBatchSubmitIndependentImages)
        withLoadingState = await fetchCurrentCanvasProject(config, project.id);
      directTasks.push({
        taskId: task.taskId,
        nodeId: sourceId,
        model: selectedModel,
      });
    } else if (mode === "video") {
      const videoRequest = await buildCanvasVideoRequest(
        source,
        currentState,
        project.id,
        backendApi,
        op,
      );
      const task = await backendApi.canvasRunGeneration(videoRequest);
      directTasks.push({
        taskId: task.taskId,
        nodeId: sourceId,
        model: String(videoRequest.model || ""),
      });
    } else if (mode === "audio") {
      const audioRequest = buildCanvasAudioRequest(source, currentState, project.id, op);
      const task = await backendApi.canvasRunGeneration(audioRequest);
      directTasks.push({
        taskId: task.taskId,
        nodeId: sourceId,
        model: String(audioRequest.model || ""),
      });
    } else {
      throw new Error(`Backend 画布生成执行器暂未注册模式：${mode}`);
    }
  }
  if (canBatchSubmitIndependentImages && directTasks.length)
    withLoadingState = await fetchCurrentCanvasProject(config, project.id);
  const response: Record<string, unknown> = {
    ok: true,
    intent: name.startsWith("canvas_generate_")
      ? name.replace("canvas_generate_", "generate_")
      : undefined,
    projectId: withLoadingState.id,
    revision: operationResponse.revision,
    operationId: operationResponse.operationId,
    operationResults,
    affectedNodeIds: affectedNodeIds(ops),
    directTasks,
    next:
      directTasks.length === 1
        ? waitTasksAction([directTasks[0].taskId])
        : directTasks.length > 1
        ? waitTasksAction(directTasks.map((task) => task.taskId))
        : undefined,
  };
  return response;
}

function affectedNodeIds(operations: Array<Record<string, unknown>>) {
  const ids = new Set<string>();
  for (const operation of operations) {
    for (const key of ["id", "nodeId", "fromNodeId", "toNodeId"]) {
      const value = String(operation[key] || "").trim();
      if (value) ids.add(value);
    }
    for (const value of Array.isArray(operation.ids) ? operation.ids : []) {
      const id = String(value || "").trim();
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

function buildCanvasAudioRequest(source: Record<string, unknown>, _project: Record<string, unknown>, projectId: string, op: Record<string, unknown>): CanvasGenerationCommand {
  const metadata = recordOf(source.metadata);
  const params = { ...recordOf(metadata.audioParams), ...recordOf(metadata.comfyParams), ...recordOf(op.params) };
  const model = String(op.model || metadata.model || metadata.audioModel || "").trim();
  if (!model) throw new Error("画布音频生成缺少 model");
  return {
    mode: "audio",
    model,
    projectId,
    nodeId: String(source.id || ""),
    prompt: sanitizeCanvasPrompt(String(op.prompt || metadata.prompt || metadata.composerContent || "")),
    params: {
      ...params,
      voice: String(op.voice || metadata.audioVoice || params.voice || "alloy"),
      format: String(op.format || metadata.audioFormat || params.format || "mp3"),
      speed: String(op.speed || metadata.audioSpeed || params.speed || "1"),
      instructions: String(op.instructions || metadata.audioInstructions || params.instructions || ""),
    },
    clientTaskId: String(op.idempotencyKey || `canvas-audio-${crypto.randomUUID()}`),
  };
}

async function executeMcpAssetCommand(
  backendApi: ReturnType<typeof createBackendClient>,
  name: "assets_add" | "assets_upsert_batch",
  input: Record<string, unknown>,
) {
  const operationId = String(input.operationId || "");
  const targetId = "asset-library";
  if (!operationId) throw Object.assign(new Error("素材写入必须提供稳定 operationId"), { code: "INVALID_INPUT" });
  const request = { ...input };
  delete request.operationId;
  const identity = { tool: name, targetId, request };
  const existing = await backendApi.checkMcpCommandReceipt(operationId, identity);
  if (existing.command?.status === "committed") return { ...recordOf(existing.command.receipt), replayed: true };
  if (existing.command?.status === "rejected") throw Object.assign(new Error(String(recordOf(existing.command.error).message || "素材命令已拒绝")), { code: String(recordOf(existing.command.error).code || "MCP_COMMAND_REJECTED") });
  let assets = Array.isArray(recordOf(existing.command?.payload).assets)
      ? recordOf(existing.command?.payload).assets as Array<Record<string, unknown>>
      : undefined;
  if (!assets) {
      const now = new Date().toISOString();
      const items = name === "assets_add" ? [input] : Array.isArray(input.items) ? input.items as Array<Record<string, unknown>> : [];
      assets = items.map((item, index) => ({
          id: String(item.id || `asset-${crypto.randomUUID()}`),
          kind: String(item.kind || (name === "assets_add" ? input.kind : "image")),
          title: String(item.title || ""),
          coverUrl: String(item.coverUrl || item.imageUrl || ""),
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          folderId: item.folderId == null ? null : String(item.folderId),
          ...(item.dramaId == null ? {} : { dramaId: String(item.dramaId) }),
          data: name === "assets_add" ? { content: input.content || "", dataUrl: input.imageUrl || "" } : recordOf(item.data),
          note: item.note == null ? null : String(item.note),
          source: item.source == null ? null : String(item.source),
          metadata: name === "assets_add" ? {} : recordOf(item.metadata),
          createdAt: now,
          updatedAt: now,
          ...(item.canvasSource ? { canvasSource: item.canvasSource } : {}),
          _batchIndex: index,
      }));
      for (const asset of assets) delete asset._batchIndex;
      // 归一化后再冻结：资产契约字段名由 Backend 定，不能依赖调用方写对画布节点字段名。
      for (const asset of assets) {
        if (String(asset.kind) !== "scene") continue;
        asset.data = normalizeSceneAsset(asset).asset.data;
      }
      for (const asset of assets) assertAssetDataContract(asset);
      const frozen = await backendApi.prepareMcpCommand({ operationId, ...identity, payload: { assets }, receipt: { count: assets.length, assetIds: assets.map(asset => String(asset.id)) } });
      if (frozen.status === "committed") return { ...recordOf(frozen.receipt), replayed: true };
      if (frozen.status === "rejected") throw Object.assign(new Error(String(recordOf(frozen.error).message || "素材命令已拒绝")), { code: String(recordOf(frozen.error).code || "MCP_COMMAND_REJECTED") });
      const frozenAssets = recordOf(frozen.payload).assets;
      if (Array.isArray(frozenAssets)) assets = frozenAssets as Array<Record<string, unknown>>;
  }
  return backendApi.commitMcpAssetCommand({ operationId, tool: name, request, assets });
}

/** 按 kind 校验资产 data 契约；不合法的资产直接拒绝写入，避免渲染期才崩。 */
function assertAssetDataContract(asset: Record<string, unknown>) {
  const schema = assetDataSchema(String(asset.kind || ""));
  if (!schema) return;
  const parsed = schema.safeParse(asset.data);
    if (parsed.success) return;
    throw Object.assign(
        new Error(`资产 ${String(asset.id || "(无 id)")}（kind=${String(asset.kind || "?")}）的 data 不符合前端契约：${describeAssetIssues(parsed.error)}`),
        { code: "INVALID_INPUT" },
    );
}

function registerBackendCanvasTools(
  server: McpServer,
  config: ResolvedConfig,
  backendApi: ReturnType<typeof createBackendClient>,
  state: McpSessionState,
  recordEvent: McpEventRecorder,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
) {
  for (const name of toolNames.filter(isCollaborationTool)) {
    server.registerTool(
      name,
      {
        description: toolDescriptions[name],
        inputSchema: toolInputSchemas[name],
      },
      async (input: unknown) =>
        textResult(
          await executeCollaborationTool(backendApi, name, input, {
            clientId: state.clientId,
            kind: "mcp",
            label: "MCP",
          }),
        ),
    );
  }
  for (const name of BACKEND_CANVAS_TOOLS) {
    const schema = toolInputSchemas[name];
    // Pass zod schema (not schema.shape) so MCP SDK walks each property and
    // serializes the .describe() text into JSON Schema "description" fields.
    // Using .shape bypasses the conversion and drops every field description,
    // making OpenAI tool-use guess at fields like items/tags/x-vs-dx.
    server.registerTool(
      name,
      {
        description: toolDescriptions[name],
        inputSchema: schema,
      },
      async (rawInput: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        const traceId = crypto.randomUUID();
        const startedAt = Date.now();
        // 宿主把模型输出流拼装成参数时偶发复制整个 ops 数组或吞掉 type；先修再校验。
        const repaired = repairMcpToolArguments(rawInput);
        if (repaired.changed) logger.warn("MCP 工具参数在传输层损坏，已按最小规则修复", { tool: name, ...repaired.repairs });
        const inputSummary = { ...summarizeMcpToolInput(repaired.input, name, optionalText(mcpInputProjectId(repaired.input, state)), state.profile), schemaHash: state.runtimeInfo?.().toolSchemaHash, schemaMode: state.schemaMode, ...(repaired.changed ? { transportRepairs: repaired.repairs } : {}) };
        await recordMcpObservabilityEvent(recordEvent, {
          sessionId: state.clientId,
          traceId,
          event: "tool.started",
          tool: name,
          projectId: optionalText(mcpInputProjectId(repaired.input, state)),
          nodeId: optionalText(mcpInputNodeId(repaired.input)),
          inputSummary,
        });
        try {
          const input = schema.parse(repaired.input) as Record<string, unknown>;
          const raw = await executeDirectCanvasTool(
            config,
            backendApi,
            state,
            name,
            input,
            getBrowserActiveProjectId,
            extra.signal,
          );
          const value = applyReadShortCircuit(name, input, await applyWaitFold(backendApi, name, input, raw, extra.signal)).value;
          const context = mcpToolResultContext(value, input, state, name);
          // 画布类工具绕过上面的通用包装，因此在这里施加同一道输出上限。
          enforceToolOutputLimit(name, value);
          await recordMcpObservabilityEvent(recordEvent, {
            sessionId: state.clientId,
            traceId,
            event: "tool.succeeded",
            tool: name,
            durationMs: Date.now() - startedAt,
            inputSummary,
            ...context,
          });
          return textResult(name === "mcp_get_command_receipt" ? value : withTraceId(value, traceId));
        } catch (error) {
          const details = classifyToolError(error, rawInput, state, name);
          const errorContext = mcpToolErrorContext(error, rawInput, state, name);
          await recordMcpObservabilityEvent(recordEvent, {
            sessionId: state.clientId,
            traceId,
            event: "tool.failed",
            tool: name,
            projectId: optionalText(mcpInputProjectId(rawInput, state)),
            nodeId: optionalText(mcpInputNodeId(rawInput)),
            durationMs: Date.now() - startedAt,
            errorCode: details.code,
            recoverable: details.recoverable,
            suggestedTool: details.suggestedTool,
            inputSummary,
            ...errorContext,
            outputSummary: {
              ...recordOf(errorContext.outputSummary),
              errorCode: details.code,
              ...payloadOverflowSummary(error),
            },
          });
          return toolErrorResult(error, name, rawInput, state, traceId, details);
        }
      },
    );
  }
  // 导入本机图片到智能图片节点：普通 image 节点只保留为旧数据，不再由 MCP 创建。
  server.registerTool(
    "canvas_import_local_images",
    {
      description:
        "把本机图片文件导入当前活动画布，创建 config 类型的智能图片节点（smart=true、generationMode=image），图片保存在智能节点的成功结果槽中，可继续作为参考或进行图生图。不会创建普通 image 节点。省略 projectId 时使用本 MCP 会话当前画布（或唯一画布）；附件已在本机时直接传它的绝对路径，不必再次转存。",
      inputSchema: z.object({
        projectId: z.string().optional().describe("可选：明确指定目标画布；省略时使用当前活动画布"),
        items: z.array(z.union([
          z.string().min(1).describe("本地图片绝对路径"),
          z.object({ filePath: z.string().min(1), title: z.string().optional() }),
        ])).min(1).max(64).describe("按顺序导入的本地图片"),
        x: z.number().optional().describe("首个节点的画布 X；省略时自动放置"),
        y: z.number().optional().describe("首个节点的画布 Y；省略时自动放置"),
        width: z.number().positive().optional().describe("显示宽度；省略时按原图像素宽度"),
        gap: z.number().min(0).optional().describe("节点间距，默认 48"),
        columns: z.number().int().min(1).max(12).optional().describe("排列列数，默认 4"),
        titlePrefix: z.string().optional().describe("标题前缀"),
        docType: z.string().optional().describe("写入 metadata.docType"),
        role: z.enum(["character_turnaround", "character_identity", "scene", "storyboard", "prop", "style"]).optional().describe("可选参考角色标签"),
      }),
    },
    async (rawInput: Record<string, unknown>) => {
      const target = await resolveMcpProjectIdWithUniqueFallback(config, state, rawInput.projectId, getBrowserActiveProjectId);
      if (!target.projectId) throw new Error("当前会话没有活动画布；请先在 Canvas 选择目标画布，再重试");
      const project = await fetchCurrentCanvasProject(config, target.projectId);
      const sources = normalizeImportSources(rawInput.items);
      const gap = Math.max(0, Number(rawInput.gap ?? 48));
      const columns = Math.max(1, Math.min(12, Number(rawInput.columns ?? 4)));
      const requestedWidth = Number(rawInput.width) > 0 ? Number(rawInput.width) : 0;
      const titlePrefix = String(rawInput.titlePrefix || "").trim();
      const docType = String(rawInput.docType || "").trim();
      const role = String(rawInput.role || "").trim();
      const firstPosition = recordOf(nodesOf(project)[0]?.position);
      const baseX = rawInput.x === undefined ? (nodesOf(project)[0] ? Number(firstPosition.x || 0) + 560 : 120) : Number(rawInput.x);
      const baseY = rawInput.y === undefined ? (nodesOf(project)[0] ? Number(firstPosition.y || 0) : 120) : Number(rawInput.y);
      const operations: Array<Record<string, unknown>> = [];
      const created: Array<Record<string, unknown>> = [];
      const failed: Array<Record<string, unknown>> = [];

      for (const [index, source] of sources.entries()) {
        try {
          const prepared = await readImportableImage(source);
          const size = prepared.width && prepared.height ? { width: prepared.width, height: prepared.height } : probeImageSize(prepared.data);
          const media = await uploadMediaBinary(config, prepared.data, {
            name: prepared.name,
            mimeType: prepared.mimeType,
            category: "library",
            width: size.width || null,
            height: size.height || null,
          });
          const width = requestedWidth || (size.width || 400);
          const height = Math.max(1, Math.round(width * (size.width > 0 && size.height > 0 ? size.height / size.width : 0.5625)));
          const column = index % columns;
          const row = Math.floor(index / columns);
          const id = "config-image-" + crypto.randomUUID();
          const imageId = "imported-" + crypto.randomUUID();
          const title = source.title || (titlePrefix ? `${titlePrefix} · ${prepared.name}` : prepared.name);
          const position = { x: baseX + column * (width + gap), y: baseY + row * (height + gap) };
          const metadata: Record<string, unknown> = {
            smart: true,
            generationMode: "image",
            prompt: "",
            images: [{
              id: imageId,
              status: "success",
              content: media.url,
              storageKey: media.storageKey,
              naturalWidth: size.width || null,
              naturalHeight: size.height || null,
              bytes: media.bytes,
              mimeType: prepared.mimeType,
            }],
            primaryImageId: imageId,
            activeImageHistoryId: imageId,
            activeImageHistoryExplicit: false,
            status: "success",
            importSource: { kind: "local-file", fileName: prepared.name, importedAt: new Date().toISOString() },
            ...(docType ? { docType } : {}),
            ...(role ? { role } : {}),
          };
          operations.push({ type: "add_node", nodeType: "config", id, title, position, width, height, metadata });
          created.push({ id, title, nodeType: "config", smart: true, generationMode: "image", imageId, storageKey: media.storageKey, url: media.url, bytes: media.bytes, mimeType: prepared.mimeType, width: size.width, height: size.height, position });
        } catch (error) {
          failed.push({ fileName: source.filePath.split(/[\\/]/).pop(), error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (!operations.length) throw new Error(`没有可导入的图片：${failed.map(item => `${item.fileName}（${item.error}）`).join("；")}`);
      const applied = await applyBackendCanvasOperations(config, project.id, Number(project.revision || 0), operations, state.clientId);
      const result = { ok: true, projectId: project.id, projectTitle: project.title, requested: sources.length, count: created.length, created, ...(failed.length ? { failed } : {}), revision: applied.revision };
      enforceToolOutputLimit("canvas_import_local_images", result);
      return textResult(result);
    },
  );

  // 导入本机视频到智能视频节点：普通 video 节点只保留为旧数据，不再由 MCP 创建。
  server.registerTool(
    "canvas_import_local_videos",
    {
      description:
        "把本机视频文件导入当前活动画布，创建 config 类型的智能视频节点（smart=true、generationMode=video），视频保存在节点 metadata 顶层结果槽（content/storageKey/mimeType/bytes/naturalWidth/naturalHeight/durationMs），可继续作为视频编辑的源视频参考。不会创建普通 video 节点。省略 projectId 时使用本 MCP 会话当前画布（或唯一画布）；附件已在本机时直接传它的绝对路径，不必再次转存。",
      inputSchema: z.object({
        projectId: z.string().optional().describe("可选：明确指定目标画布；省略时使用当前活动画布"),
        items: z.array(z.union([
          z.string().min(1).describe("本地视频绝对路径"),
          z.object({ filePath: z.string().min(1), title: z.string().optional() }),
        ])).min(1).max(64).describe("按顺序导入的本地视频，支持 mp4/mov/webm/mkv/avi 等"),
        x: z.number().optional().describe("首个节点的画布 X；省略时自动放置"),
        y: z.number().optional().describe("首个节点的画布 Y；省略时自动放置"),
        width: z.number().positive().optional().describe("显示宽度；省略时使用默认宽度 400"),
        gap: z.number().min(0).optional().describe("节点间距，默认 48"),
        columns: z.number().int().min(1).max(12).optional().describe("排列列数，默认 2"),
        titlePrefix: z.string().optional().describe("标题前缀"),
        docType: z.string().optional().describe("写入 metadata.docType"),
      }),
    },
    async (rawInput: Record<string, unknown>) => {
      const target = await resolveMcpProjectIdWithUniqueFallback(config, state, rawInput.projectId, getBrowserActiveProjectId);
      if (!target.projectId) throw new Error("当前会话没有活动画布；请先在 Canvas 选择目标画布，再重试");
      const project = await fetchCurrentCanvasProject(config, target.projectId);
      const sources = normalizeVideoImportSources(rawInput.items);
      const gap = Math.max(0, Number(rawInput.gap ?? 48));
      const columns = Math.max(1, Math.min(12, Number(rawInput.columns ?? 2)));
      const requestedWidth = Number(rawInput.width) > 0 ? Number(rawInput.width) : 0;
      const titlePrefix = String(rawInput.titlePrefix || "").trim();
      const docType = String(rawInput.docType || "").trim();
      const firstPosition = recordOf(nodesOf(project)[0]?.position);
      const baseX = rawInput.x === undefined ? (nodesOf(project)[0] ? Number(firstPosition.x || 0) + 560 : 120) : Number(rawInput.x);
      const baseY = rawInput.y === undefined ? (nodesOf(project)[0] ? Number(firstPosition.y || 0) : 120) : Number(rawInput.y);
      const operations: Array<Record<string, unknown>> = [];
      const created: Array<Record<string, unknown>> = [];
      const failed: Array<Record<string, unknown>> = [];

      for (const [index, source] of sources.entries()) {
        try {
          const prepared = await readImportableVideo(source);
          // ffprobe 不可用或探测失败时返回 null，媒体仍照常落库，不强依赖。
          const probe = await probeMedia(prepared.filePath);
          const naturalWidth = Number(probe?.width) > 0 ? Number(probe?.width) : null;
          const naturalHeight = Number(probe?.height) > 0 ? Number(probe?.height) : null;
          const durationMs = Number(probe?.durationMs) > 0 ? Number(probe?.durationMs) : null;
          const media = await uploadMediaBinary(config, prepared.data, {
            name: prepared.name,
            mimeType: prepared.mimeType,
            category: "library",
            width: naturalWidth,
            height: naturalHeight,
          });
          const width = requestedWidth || 400;
          const height = naturalWidth && naturalHeight
            ? Math.max(1, Math.round(width * naturalHeight / naturalWidth))
            : Math.round(width * 9 / 16);
          const column = index % columns;
          const row = Math.floor(index / columns);
          const id = "config-video-" + crypto.randomUUID();
          const title = source.title || (titlePrefix ? `${titlePrefix} · ${prepared.name}` : prepared.name);
          const position = { x: baseX + column * (width + gap), y: baseY + row * (height + gap) };
          const metadata: Record<string, unknown> = {
            smart: true,
            generationMode: "video",
            prompt: "",
            status: "success",
            content: media.url,
            storageKey: media.storageKey,
            mimeType: prepared.mimeType,
            bytes: media.bytes,
            naturalWidth,
            naturalHeight,
            ...(durationMs ? { durationMs } : {}),
            importSource: { kind: "local-file", fileName: prepared.name, importedAt: new Date().toISOString() },
            ...(docType ? { docType } : {}),
          };
          operations.push({ type: "add_node", nodeType: "config", id, title, position, width, height, metadata });
          created.push({ id, title, nodeType: "config", smart: true, generationMode: "video", storageKey: media.storageKey, url: media.url, bytes: media.bytes, mimeType: prepared.mimeType, naturalWidth, naturalHeight, ...(durationMs ? { durationMs } : {}), position });
        } catch (error) {
          failed.push({ fileName: source.filePath.split(/[\\/]/).pop(), error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (!operations.length) throw new Error(`没有可导入的视频：${failed.map(item => `${item.fileName}（${item.error}）`).join("；")}`);
      const applied = await applyBackendCanvasOperations(config, project.id, Number(project.revision || 0), operations, state.clientId);
      const result = { ok: true, projectId: project.id, projectTitle: project.title, requested: sources.length, count: created.length, created, ...(failed.length ? { failed } : {}), revision: applied.revision };
      enforceToolOutputLimit("canvas_import_local_videos", result);
      return textResult(result);
    },
  );

  // ── H3 节点历史运行产物（按需取，替代 metadata.materials 字段）──
  server.registerTool(
    "h3_get_node_materials",
    {
      description: toolDescriptions.h3_get_node_materials,
      inputSchema: toolInputSchemas.h3_get_node_materials,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = toolInputSchemas.h3_get_node_materials.parse(rawInput) as {
        projectId?: string;
        nodeId: string;
        segmentId?: string;
        limit?: number;
      };
      const projectId = (await resolveMcpProjectIdWithUniqueFallback(config, state, input.projectId, getBrowserActiveProjectId)).projectId;
      if (!projectId)
        throw new Error(
          "缺少 projectId（先调用 canvas_set_active_project 或显式传入）",
        );
      const project = await fetchCurrentCanvasProject(config, projectId);
      if (!project) throw new Error(`画布不存在: ${projectId}`);
      const materials = await backendApi.getH3NodeMaterials(
        project.id,
        String(input.nodeId),
        Number(input.limit || 50),
        input.segmentId ? String(input.segmentId) : undefined,
      );
      const result = { ok: true, projectId: project.id, nodeId: String(input.nodeId), materials };
      enforceToolOutputLimit("h3_get_node_materials", result);
      return textResult(result);
    },
  );
  server.registerTool("assets_get", { description: toolDescriptions.assets_get, inputSchema: toolInputSchemas.assets_get }, async (rawInput: Record<string, unknown>) => {
    const input = toolInputSchemas.assets_get.parse(rawInput) as Record<string, unknown>;
    const response = await backendApi.get<{ asset?: Record<string, unknown> }>(assetLibraryItemPath(String(input.id)));
    if (!response.asset) throw Object.assign(new Error("素材不存在"), { code: "ASSET_NOT_FOUND" });
    return textResult(response.asset);
  });
  server.registerTool("assets_patch", { description: toolDescriptions.assets_patch, inputSchema: toolInputSchemas.assets_patch }, async rawInput => {
    const { id, patch, ...context } = toolInputSchemas.assets_patch.parse(rawInput);
    const result = await backendApi.patchAsset(id, patch, context);
    return textResult({ ok: result.ok, assetId: result.asset.id, operationId: result.operationId, replayed: result.replayed, source: result.source, sourceRevision: result.sourceRevision });
  });
  server.registerTool("assets_get_write_receipt", { description: toolDescriptions.assets_get_write_receipt, inputSchema: toolInputSchemas.assets_get_write_receipt }, async rawInput => {
    const { operationId } = toolInputSchemas.assets_get_write_receipt.parse(rawInput);
    return textResult(await backendApi.get(assetWriteReceiptPath(operationId)));
  });
  for (const name of ["assets_list", "assets_add", "assets_upsert_batch"] as ToolName[]) {
    const schema = toolInputSchemas[name];
    server.registerTool(
      name,
      { description: toolDescriptions[name], inputSchema: schema },
      async (rawInput: Record<string, unknown>) => {
        const repaired = repairMcpToolArguments(rawInput);
        if (repaired.changed) logger.warn("素材工具参数在传输层损坏，已按最小规则修复", { tool: name, ...repaired.repairs });
        const input = schema.parse(repaired.input) as Record<string, unknown>;
        if (name === "assets_list") {
          return textResult(await backendApi.get(assetLibraryPath({ ...input, page: Number(input.page || 1), pageSize: Number(input.pageSize || 20) }, "summary")));
        }
        if (name === "assets_add" || name === "assets_upsert_batch") return textResult(await executeMcpAssetCommand(backendApi, name, input));
        throw new Error(`不支持的素材工具：${name}`);
      },
    );
  }
  // ── 画布管理（创建/删除/切换） ──────────────────────────────────────
  server.registerTool(
    "canvas_create_project",
    {
      description:
        "创建独立画布。画布是生产资产容器，不直接挂在剧目下；要归属某一集，请在 drama_create_episode 或 drama_update_episode 中传 canvasId。",
      inputSchema: z.object({
        title: z
          .string()
          .optional()
          .describe("画布标题；不传时为「未命名画布」"),
      }),
    },
    async (rawInput: Record<string, unknown>) => {
      const title =
        String(rawInput.title || "未命名画布").trim() || "未命名画布";
      const now = new Date().toISOString();
      const id = nanoid();
      const project: CanvasProject = {
        id,
        title,
        createdAt: now,
        updatedAt: now,
        revision: 0,
        nodes: [],
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "lines",
        showImageInfo: false,
        globalPrompt: "",
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      const saved = await saveCanvasProject(config, project);
      state.activeProjectId = id;
      state.activeProjectSource = "session";
      return textResult({
        ok: true,
        id: saved.id,
        title: saved.title,
        createdAt: saved.createdAt,
      });
    },
  );
  const dramaCreateProjectSchema = z.object({
    name: z.string().trim().min(1).max(200),
    outline: z.string().optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
    coverStorageKey: z.string().nullable().optional(),
  });
  server.registerTool(
    "drama_create_project",
    {
      description:
        "在短剧制作台创建新的剧目。返回剧目 id、名称和资料；创建后会同步到短剧制作台。",
      inputSchema: dramaCreateProjectSchema,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = dramaCreateProjectSchema.parse(rawInput);
      const now = new Date().toISOString();
      const folder = {
        id: nanoid(),
        name: input.name,
        createdAt: now,
        updatedAt: now,
        outline: input.outline?.trim() || "",
        description: input.description?.trim() || "",
        coverStorageKey: input.coverStorageKey ?? null,
        tags: (input.tags || []).map((tag) => tag.trim()).filter(Boolean),
        isDrama: true,
      };
      const saved = await backendApi.post<{
        ok: boolean;
        folder?: Record<string, unknown>;
      }>("/canvas/folders", folder);
      return textResult({ ok: true, folder: saved.folder || folder });
    },
  );
  const episodeSourceFields = {
    sourceFormat: z.enum(["novel", "script", "storyboard"]).optional().describe("原文格式：小说、剧本或分镜稿"),
    sourceText: z.string().optional().describe("分集原文；创建时与 chapterIds 二选一"),
  };
  const dramaCreateEpisodeSchema = z.object({
    ...episodeSourceFields,
    chapterIds: z.array(z.string().min(1)).min(1).max(12).optional().describe("关联已有剧目章节；与 sourceText 二选一"),
    dramaId: z
      .string()
      .trim()
      .min(1)
      .describe("剧目 ID；来自 drama_create_project 返回的 folder.id"),
    episodeNumber: z
      .number()
      .int()
      .min(1)
      .describe("分集编号，从 1 开始；同一剧目不可重复"),
    title: z.string().optional().describe("分集标题；不传时默认「第 N 集」"),
    synopsis: z
      .string()
      .optional()
      .describe("分集剧情/梗概，独立存储在分集实体，不要只写进画布文本节点"),
    fullPlot: z.string().optional().describe("旧剧情概述；正式剧本请写入分集制作稿"),
    canvasId: z
      .string()
      .nullable()
      .optional()
      .describe("绑定的画布 ID；不传或 null 表示暂不绑定。画布只能绑定一集"),
  });
  const dramaUpdateEpisodeSchema = z.object({
    ...episodeSourceFields,
    episodeId: z.string().trim().min(1).describe("分集 ID"),
    episodeNumber: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("新的分集编号；同一剧目不可重复"),
    title: z.string().optional().describe("新的分集标题"),
    synopsis: z.string().optional().describe("新的分集剧情/梗概"),
    fullPlot: z.string().optional().describe("旧剧情概述；正式剧本请写入分集制作稿"),
    canvasId: z
      .string()
      .nullable()
      .optional()
      .describe("新的画布 ID；传 null 解除绑定"),
  });
  server.registerTool("drama_get_project", {
    description: toolDescriptions.drama_get_project,
    inputSchema: toolInputSchemas.drama_get_project,
  }, async (rawInput) => {
    const input = toolInputSchemas.drama_get_project.parse(rawInput);
    const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    const dramaId = String(input.dramaId || active?.dramaId || "").trim();
    if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
    const drama = await backendApi.getDramaProject(dramaId, input.view);
    return textResult({ drama, activeDramaId: dramaId });
  });
  server.registerTool("drama_set_active_project", {
    description: toolDescriptions.drama_set_active_project,
    inputSchema: toolInputSchemas.drama_set_active_project,
  }, async (rawInput) => {
    const input = toolInputSchemas.drama_set_active_project.parse(rawInput);
    const dramaId = String(input.dramaId || "").trim();
    if (dramaId) {
      await backendApi.getDramaProject(dramaId);
      state.activeDramaId = dramaId;
      state.activeDramaSource = "session";
      return textResult({ ok: true, activeDramaId: dramaId, source: "session-pinned" });
    }
    state.activeDramaId = null;
    state.activeDramaSource = "browser";
    const active = await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    return textResult({ ok: true, activeDramaId: active.dramaId || null, source: active.source });
  });
  server.registerTool(
    "drama_list_episodes",
    {
      description: toolDescriptions.drama_list_episodes,
      inputSchema: toolInputSchemas.drama_list_episodes,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = toolInputSchemas.drama_list_episodes.parse(rawInput);
      if (input.keyword) return textResult(await backendApi.searchDramaEpisodes(input.keyword, input.page, input.pageSize, input.dramaId));
      const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
      const dramaId = String(input.dramaId || active?.dramaId || "").trim();
      if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
      return textResult(await backendApi.listDramaEpisodeSummaries(dramaId, input.page, input.pageSize));
    },
  );
  server.registerTool(
    "drama_get_episode",
    {
      description: toolDescriptions.drama_get_episode,
      inputSchema: toolInputSchemas.drama_get_episode,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = toolInputSchemas.drama_get_episode.parse(rawInput);
      const result = input.view === "full"
        ? await backendApi.get(`/drama/episodes/${encodeURIComponent(input.episodeId.trim())}?${new URLSearchParams({ view: "full", canvasView: input.canvasView, plotChunkBytes: String(input.fullPlotChunkBytes), ...(input.fullPlotCursor ? { plotCursor: input.fullPlotCursor } : {}) })}`)
        : await backendApi.getDramaEpisode(input.episodeId.trim(), input.view);
      if (input.view !== "full") return textResult(result);
      enforceToolOutputLimit("drama_get_episode", result);
      return textResult(result);
    },
  );
  server.registerTool(
    "drama_create_episode",
    {
      description:
        "创建剧目下的一集。分集是剧目与画布之间的实体，剧情字段独立保存；可选绑定一个已有画布。",
      inputSchema: dramaCreateEpisodeSchema,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = dramaCreateEpisodeSchema.parse(rawInput);
      const { dramaId, ...data } = input;
      const result = await backendApi.createDramaEpisode(dramaId, data) as Record<string, any>;
      const episode = recordOf(result.episode);
      if (!episode.id || result.ok === false) return textResult(result);
      const { sourceText, fullPlot: _fullPlot, ...summary } = episode;
      return textResult({ ok: true, episode: summary, hasSource: Boolean(String(sourceText || "").trim() || (Array.isArray(episode.chapterIds) && episode.chapterIds.length)),
        nextRead: { tool: "drama_get_episode", input: { episodeId: episode.id, view: "summary" } } });
    },
  );
  server.registerTool(
    "drama_update_episode",
    {
      description:
        "更新分集字段或更换绑定画布。传 canvasId=null 可解除绑定，不会删除画布或分集剧情。",
      inputSchema: dramaUpdateEpisodeSchema,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = dramaUpdateEpisodeSchema.parse(rawInput);
      const { episodeId, ...patch } = input;
      const result = await backendApi.updateDramaEpisode(episodeId, patch) as Record<string, any>;
      const episode = recordOf(result.episode);
      return textResult({
        ok: result.ok !== false,
        episode: {
          id: String(episode.id || episodeId),
          episodeNumber: episode.episodeNumber,
          title: episode.title,
          canvasId: episode.canvasId ?? null,
          sourceFormat: episode.sourceFormat,
        },
        updatedFields: Object.keys(patch),
        nextRead: { tool: "drama_get_episode", input: { episodeId, view: "summary" } },
      });
    },
  );
  server.registerTool(
    "drama_delete_episode",
    {
      description: "删除分集记录；不会删除其绑定的画布，画布会变成独立资产。",
      inputSchema: z.object({
        episodeId: z.string().trim().min(1).describe("分集 ID"),
      }),
    },
    async (rawInput: Record<string, unknown>) => {
      const episodeId = String(rawInput.episodeId).trim();
      return textResult({
        episodeId,
        ...(await backendApi.deleteDramaEpisode(episodeId)),
      });
    },
  );
  server.registerTool("asset_spec_get", {
    description: toolDescriptions.asset_spec_get,
    inputSchema: toolInputSchemas.asset_spec_get,
  }, async (rawInput) => {
    const input = toolInputSchemas.asset_spec_get.parse(rawInput);
    if (input.assetId) return textResult(await backendApi.getAssetSpec(input.assetId.trim()));
    const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    const dramaId = String(input.dramaId || active?.dramaId || "").trim();
    if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
    return textResult(await backendApi.listDramaAssetSpecs(dramaId));
  });
  server.registerTool("asset_spec_update", {
    description: toolDescriptions.asset_spec_update,
    inputSchema: toolInputSchemas.asset_spec_update,
  }, async (rawInput) => {
    const input = toolInputSchemas.asset_spec_update.parse(rawInput);
    const result = await backendApi.updateAssetSpec(input.assetId.trim(), {
      kind: input.kind,
      spec: input.spec,
      ...(input.wantPrompt ? { wantPrompt: true } : {}),
    });
    return textResult(result);
  });
  server.registerTool("drama_stage_status", {
    description: toolDescriptions.drama_stage_status,
    inputSchema: toolInputSchemas.drama_stage_status,
  }, async (rawInput) => {
    const input = toolInputSchemas.drama_stage_status.parse(rawInput);
    const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    const dramaId = String(input.dramaId || active?.dramaId || "").trim();
    if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
    const stage = await backendApi.getDramaStage(dramaId);
    return textResult({ ...stage, activeDramaId: dramaId });
  });
  server.registerTool("drama_get_planning", {
    description: toolDescriptions.drama_get_planning,
    inputSchema: toolInputSchemas.drama_get_planning,
  }, async (rawInput) => {
    const input = toolInputSchemas.drama_get_planning.parse(rawInput);
    const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    const dramaId = String(input.dramaId || active?.dramaId || "").trim();
    if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
    const planning = await backendApi.getDramaPlanning(dramaId, input.includeSourceScript);
    return textResult({ ...planning, activeDramaId: dramaId, nextRead: { tool: "drama_update_planning", input: { dramaId, expectedUpdatedAt: planning.updatedAt } } });
  });
  server.registerTool("drama_update_planning", {
    description: toolDescriptions.drama_update_planning,
    inputSchema: toolInputSchemas.drama_update_planning,
  }, async (rawInput) => {
    const input = toolInputSchemas.drama_update_planning.parse(rawInput);
    const active = input.dramaId ? undefined : await resolveMcpDramaId(state, backendApi, getBrowserActiveProjectId);
    const dramaId = String(input.dramaId || active?.dramaId || "").trim();
    if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
    const { dramaId: _ignored, ...patch } = input;
    if (!Object.keys(patch).length) throw new Error("没有要写的字段；至少传 sourceScript / outline / topic / outlineDetail / outlineModel 之一");
    const result = await backendApi.updateDramaPlanning(dramaId, patch);
    return textResult({ ...result, activeDramaId: dramaId, nextRead: { tool: "drama_get_planning", input: { dramaId } } });
  });
  server.registerTool("production_initialize_from_current_demand", {
    description: "从已保存的分集 synopsis/fullPlot 原样初始化 Subject Prompt Assembly v2 正式剧本。明确的【镜头...】标记会拆成可编辑剧本段落，但不会被冒充为已定时的正式 Shot；readiness 会显示镜头、资产卡与 Clip 的后续缺口。仅允许无稿或无正文/镜头/Clip/资产/产物/活动工作游标的空壳；已有实际制作内容时拒绝覆盖。",
    inputSchema: z.object({ episodeId: z.string().trim().min(1).describe("分集 ID"), operationId: z.string().trim().min(1).describe("稳定操作 ID；重试同一请求时复用") }).strict(),
  }, async (rawInput: Record<string, unknown>) => {
    const input = z.object({ episodeId: z.string().trim().min(1), operationId: z.string().trim().min(1) }).strict().parse(rawInput);
    const base = `/drama/episodes/${encodeURIComponent(input.episodeId)}/production`;
    const prior = await backendApi.get(`${base}/operations/${encodeURIComponent(input.operationId)}/receipt`) as Record<string, unknown>;
    if (prior.found) return textResult(prior.production);
    const current = await backendApi.get(base) as { production?: { revision?: number } };
    const expectedRevision = Number(current.production?.revision || 0);
    return textResult(await backendApi.post(`${base}/ops`, {
      operationId: input.operationId, expectedRevision,
      ops: [{ type: "initialize_director_from_demand" }],
    }));
  });
  for (const name of productionWorkspaceToolNames) {
    server.registerTool(name, { description: toolDescriptions[name], inputSchema: toolInputSchemas[name] }, async (raw: Record<string, unknown>) => {
      const request = productionWorkspaceRequest(name, raw)!;
      const result = request.method === "GET" ? assertProductionSourceFields(await backendApi.get(request.path), raw) : await backendApi.post(request.path, request.body);
      if (name === "production_check_continuity") return textResult(continuityCheckReceipt(result, raw));
      if (name === "production_get_continuity") return textResult(continuityReadProjection(result, raw));
      return textResult(request.method === "GET" ? result : productionWriteReceipt(result, { tool: name, input: raw }));
    });
  }
  server.registerTool("production_diagnose_bindings", { description: toolDescriptions.production_diagnose_bindings, inputSchema: toolInputSchemas.production_diagnose_bindings }, async (rawInput: Record<string, unknown>) => {
    const query = toolInputSchemas.production_diagnose_bindings.parse(rawInput);
    const base = query.kind === "canvas" ? `/canvas/projects/${encodeURIComponent(query.id)}/production`
      : query.kind === "drama" ? `/drama/projects/${encodeURIComponent(query.id)}/production`
      : query.kind === "scene" ? `/drama/scenes/${encodeURIComponent(query.id)}/production`
      : `/drama/episodes/${encodeURIComponent(query.id)}/production`;
    const params = new URLSearchParams({ pageSize: String(query.pageSize), ...(query.segmentId ? { segmentId: query.segmentId } : {}), ...(query.cursor ? { cursor: query.cursor } : {}) });
    return textResult(await backendApi.get(`${base}/bindings?${params}`));
  });
  server.registerTool("production_get_contract", { description: toolDescriptions.production_get_contract, inputSchema: toolInputSchemas.production_get_contract }, async rawInput => {
    const input = toolInputSchemas.production_get_contract.parse(rawInput);
    validateProductionContractQuery(input);
    const query = new URLSearchParams();
    if (input.runtimeId) query.set("runtimeId", input.runtimeId);
    if (input.operationType) query.set("operationType", input.operationType);
    if (input.moduleId) query.set("moduleId", input.moduleId);
    if (input.includeRequests) query.set("includeRequests", "true");
    if (input.includePatchFields) query.set("includePatchFields", "true");
    if (input.includeSourceContract) query.set("includeSourceContract", "true");
    if (input.moduleFile) query.set("moduleFile", input.moduleFile);
    if (input.chunkBytes) query.set("chunkBytes", String(input.chunkBytes));
    if (input.cursor) query.set("cursor", input.cursor);
    const contract = await backendApi.get(`/production/contract?${query}`);
    enforceToolOutputLimit("production_get_contract", contract);
    return textResult(contract);
  });
  server.registerTool("director_subagent", { description: toolDescriptions.director_subagent, inputSchema: toolInputSchemas.director_subagent }, async raw => { const value = await executeDirectorSubagentTool(backendApi, raw); enforceToolOutputLimit("director_subagent", value); return textResult(value); });
  for (const name of productionToolNames) {
    const compact = state.schemaMode === "compact" && name === "production_edit";
    server.registerTool(name, { description: compact ? COMPACT_EDIT_DESCRIPTION : toolDescriptions[name], inputSchema: compact ? compactProductionEditSchema : toolInputSchemas[name] }, async (raw: Record<string, unknown>) => {
      const repaired = repairMcpToolArguments(raw);
      if (repaired.changed) logger.warn("制作工具参数在传输层损坏，已按最小规则修复", { tool: name, ...repaired.repairs });
      const input = toolInputSchemas[name].parse(repaired.input) as Record<string, any>;
      const blocked = await productionToolPreflight(backendApi, name, input);
      return textResult(blocked || await executeProductionTool(backendApi, name, input));
    });
  }
  /** 改编前历史只读投影：画布 H3 段 + generation_logs，与制作台使用同一共享派生口径。 */
  async function readLegacyHistory(input: Record<string, any>) {
    const episodeId = String(input.episodeId);
    const envelope = await backendApi.get(`/drama/episodes/${encodeURIComponent(episodeId)}`) as Record<string, any>;
    const projectId = String(envelope?.episode?.canvasId || "");
    const nodes = Array.isArray(envelope?.canvas?.nodes) ? envelope.canvas.nodes as Array<Record<string, any>> : [];
    const h3Segments: Array<{ nodeId: string; segment: Record<string, unknown>; archived: boolean }> = [];
    for (const node of nodes) {
      if (!isH3ProductionNodeForOwner(node, { kind: "episode", id: episodeId })) continue;
      const segments = node.metadata?.segments;
      if (Array.isArray(segments)) for (const segment of segments) h3Segments.push({ nodeId: String(node.id || ""), segment, archived: Boolean(node.metadata?.productionArchiveLabel) });
    }
    const currentIds = new Set<string>();
    let binding: Record<string, unknown> = {};
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ view: "source", sourceSection: "segments", snapshot: "draft", pageSize: "50", fields: JSON.stringify(["id"]) });
      if (cursor) query.set("cursor", cursor);
      const response = await backendApi.get(`/drama/episodes/${encodeURIComponent(episodeId)}/production?${query}`) as Record<string, any>;
      assertProductionSourceFields(response, { fields: ["id"] });
      const read = recordOf(response.production);
      if (!Object.keys(binding).length) binding = { revision: read.revision, sourceHash: read.sourceHash };
      const source = recordOf(read.source);
      const items = Array.isArray(source.items) ? source.items : [];
      for (const item of items) if (item?.id) currentIds.add(String(item.id));
      cursor = typeof source?.nextCursor === "string" && source.nextCursor ? source.nextCursor : undefined;
    } while (cursor);
    const historicalIds = new Set(h3Segments.filter(row =>
      row.archived || !currentIds.has(String(recordOf(row.segment.productionClipProjection).targetId || ""))).map(row => String(row.segment.id)));
    const logs: Record<string, unknown>[] = [];
    if (projectId && currentIds.size && historicalIds.size) {
      for (let offset = 0; ; offset += 500) {
        const params = new URLSearchParams({ projectId, limit: "500", offset: String(offset), summary: "true" });
        const page = await backendApi.get(`/generation-logs?${params}`) as { logs: Record<string, unknown>[] };
        logs.push(...page.logs.filter(log => historicalIds.has(String(log.segmentId))));
        if (page.logs.length < 500) break;
      }
    }
    const history = deriveLegacyClipHistory(h3Segments, currentIds, logs);
    // Neither the canvas nor log history is frozen by the production revision.
    return { history, binding: { ...binding, episodeId, pageSize: input.pageSize, historyHash: crypto.createHash("sha256").update(JSON.stringify(history)).digest("hex") } };
  }
  // 工具表按名字容错取值：共享层的工具集合会随弃用名单收缩，这里不能把推导类型当作固定形状。
  const descriptionOf = (name: (typeof studioToolNames)[number]) => studioToolDescriptions[name];
  const schemaOf = (name: (typeof studioToolNames)[number]) => studioToolSchemas[name];
  /**
   * MCP SDK 调用 handler 时会把 RequestHandlerExtra（signal / sessionId / _meta / authInfo…）一起带进来，
   * 而共享层这些工具用 zod `.strict()` 校验业务入参——于是每条调用都会先被判成
   * `INVALID_INPUT: Unrecognized key(s) in object: 'signal', 'sessionId', '_meta'…`。
   * 这里在业务校验前剔除纯传输层字段；业务字段的严格校验保持不变（多余业务键仍会报错）。
   */
  /** MCP SDK 附加在入参对象上的传输层字段（RequestHandlerExtra 的键），不属于业务入参。 */
  const MCP_TRANSPORT_ARG_KEYS = new Set([
    "signal", "sessionId", "sendNotification", "sendRequest", "authInfo", "requestId", "requestInfo",
    "taskId", "taskStore", "taskRequestedTtl", "closeSSEStream", "closeStandaloneSSEStream", "_meta",
  ]);
  const stripTransportArgs = (raw: unknown): Record<string, unknown> => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const source = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let stripped = false;
    for (const [key, value] of Object.entries(source)) {
      if (MCP_TRANSPORT_ARG_KEYS.has(key)) { stripped = true; continue; }
      out[key] = value;
    }
    return stripped ? out : source;
  };
  for (const name of studioToolNames) {
    server.registerTool(name, { description: descriptionOf(name), inputSchema: schemaOf(name) as any }, async (rawInput: Record<string, unknown>) => {
      const raw = schemaOf(name).parse(stripTransportArgs(rawInput)) as Record<string, any>;
      let value: unknown;
      if (name === "drama_get_legacy_clips") {
        const input = schemaOf(name).parse(raw) as Record<string, any>;
        const { history, binding } = await readLegacyHistory(input);
        value = projectLegacyHistory(input, history, binding);
      } else {
        const request = studioToolRequest(name, raw);
        const result = request.method === "GET" ? await backendApi.get(request.path) : await backendApi.post(request.path, request.body);
        value = name === "drama_restyle_impact" ? projectStudioImpact(raw, result)
          : name === "drama_pipeline_status" ? projectStudioStatus(raw, result)
            : request.method === "GET" ? result
              : studioWriteReceipt(name, raw, result);
      }
      enforceToolOutputLimit(name, value);
      return textResult(value);
    });
  }
  server.registerTool(
    "drama_delete_project",
    {
      description:
        "删除短剧制作台中的剧目及其分集、共享资产和场景画布；如剧目下还有自由画布，请将其 ID 一并传入。deleteAssets=true 时连同该剧目的资产库条目一起删除，默认保留（归属回落「未归属」）。",
      inputSchema: z.object({ id: z.string().trim().min(1), freeCanvasIds: z.array(z.string().trim().min(1)).optional(), deleteAssets: z.boolean().optional() }).shape,
    },
    async (rawInput: Record<string, unknown>) => {
      const input = z.object({ id: z.string().trim().min(1), freeCanvasIds: z.array(z.string().trim().min(1)).optional(), deleteAssets: z.boolean().optional() }).parse(rawInput);
      const result = await backendApi.delete<{ ok: boolean; deleted?: number; deletedAssets?: number }>(
        `/drama/projects/${encodeURIComponent(input.id)}`,
        { freeCanvasIds: input.freeCanvasIds || [], ...(input.deleteAssets ? { deleteAssets: true } : {}) },
      );
      if (Number(result.deleted || 0) > 0 && state.activeDramaId === input.id) {
        state.activeDramaId = null;
        state.activeDramaSource = "browser";
      }
      return textResult({
        ok: true,
        id: input.id,
        deleted: Number(result.deleted || 0) > 0,
        deletedAssets: Number(result.deletedAssets || 0),
      });
    },
  );
  server.registerTool(
    "canvas_delete_project",
    {
      description:
        "按 id 删除画布。删除后 activeProjectId 自动清空（若指向被删画布）。",
      inputSchema: z.object({ id: z.string() }).shape,
    },
    async (rawInput: Record<string, unknown>) => {
      const id = String(rawInput.id);
      const deleted = await deleteCanvasProject(config, id);
      if (state.activeProjectId === id) {
        state.activeProjectId = null;
        state.activeProjectSource = "browser";
      }
      return textResult({ ok: true, deleted: deleted > 0 });
    },
  );
  server.registerTool(
    "canvas_set_active_project",
    {
      description:
        "设置当前活动画布（后续 MCP 操作目标）。传 id 会固定本 MCP 会话的目标；不传 id 则解除固定并恢复跟随浏览器当前聚焦画布。",
      inputSchema: z.object({ id: z.string().optional() }).shape,
    },
    async (rawInput: Record<string, unknown>) => {
      const id = rawInput.id ? String(rawInput.id) : "";
      if (id) {
        const project = (await fetchCanvasProjects(config)).find(
          (item) => item.id === id,
        );
        if (!project) throw new Error(`画布不存在: ${id}`);
        state.activeProjectId = id;
        state.activeProjectSource = "session";
      } else {
        state.activeProjectId = null;
        state.activeProjectSource = "browser";
      }
      return textResult({
        ok: true,
        activeProjectId:
          state.activeProjectId ||
          getBrowserActiveProjectId?.() ||
          null,
        source: state.activeProjectId ? state.activeProjectSource : "browser",
      });
    },
  );
  server.registerTool(
    "canvas_diagnose_project",
    {
      description:
        "只读诊断指定画布，检查悬空连线、重复连线、二次生成残留参考、丢失媒体和孤立结果节点。",
      inputSchema: z.object({ projectId: z.string() }).shape,
    },
    async (rawInput: Record<string, unknown>) => {
      const projectId = String(rawInput.projectId || "").trim();
      if (!projectId) throw new Error("projectId 必填");
      return textResult(await backendApi.diagnoseCanvasProject(projectId));
    },
  );
  server.registerTool(
    "canvas_fix_diagnostics",
    {
      description:
        "按 issueId 应用诊断建议。必须明确传 projectId 和 issueIds；实际修改仍由 revision 保护的画布操作事务完成。",
      inputSchema: z.object({
        projectId: z.string(),
        issueIds: z.array(z.string()).min(1),
        expectedRevision: z.number().optional(),
      }).shape,
    },
    async (rawInput: Record<string, unknown>) => {
      const projectId = String(rawInput.projectId || "").trim();
      const report = await backendApi.diagnoseCanvasProject(projectId);
      const wanted = new Set((rawInput.issueIds as string[]).map(String));
      const selected = report.issues.filter(
        (issue) =>
          issue &&
          typeof issue === "object" &&
          wanted.has(String((issue as Record<string, unknown>).issueId || "")),
      );
      if (selected.length !== wanted.size)
        throw new Error("存在无效或已消失的 issueId，请重新诊断后再修复");
      const operations = selected.flatMap((issue) =>
        Array.isArray((issue as Record<string, unknown>).suggestedOperations)
          ? ((issue as Record<string, unknown>).suggestedOperations as Array<
              Record<string, unknown>
            >)
          : [],
      );
      if (!operations.length)
        return textResult({
          ok: true,
          fixed: [],
          message: "选中的问题没有自动修复建议，请人工处理",
        });
      const result = await backendApi.applyCanvasOperations(
        projectId,
        operations,
        rawInput.expectedRevision === undefined
          ? report.revision
          : Number(rawInput.expectedRevision),
      );
      return textResult({
        ok: true,
        fixed: selected.map((issue) =>
          String((issue as Record<string, unknown>).issueId),
        ),
        ...result,
      });
    },
  );
}

async function buildCanvasVideoRequest(
  source: Record<string, unknown>,
  project: Record<string, unknown>,
  projectId: string,
  backend: ReturnType<typeof createBackendClient>,
  op: Record<string, unknown>,
): Promise<CanvasGenerationCommand> {
  const metadata = recordOf(source.metadata);
  const segments = Array.isArray(metadata.segments)
    ? (metadata.segments as Array<Record<string, unknown>>)
    : [];
  const segmentId = String(
    op.segmentId || segments[0]?.id || "",
  );
  const segment =
    segments.find((item) => String(item.id || "") === segmentId) ||
    segments[0] ||
    {};
  const refs = (
    Array.isArray(segment.refItems)
      ? (segment.refItems as Array<Record<string, unknown>>)
      : [
          ...(Array.isArray(recordOf(segment.refs).image)
            ? (recordOf(segment.refs).image as Array<Record<string, unknown>>)
            : []),
          ...(Array.isArray(recordOf(segment.refs).video)
            ? (recordOf(segment.refs).video as Array<Record<string, unknown>>)
            : []),
          ...(Array.isArray(recordOf(segment.refs).audio)
            ? (recordOf(segment.refs).audio as Array<Record<string, unknown>>)
            : []),
        ]
  ).filter((ref) => ref.role !== "character_identity");
  const selectedModel = String(op.model || metadata.model || metadata.videoModel || "").trim();
  if (selectedModel && !/^minimax-h3(?::|$)/i.test(selectedModel)) {
    const params = { ...recordOf(metadata.comfyParams), ...recordOf(op.params) };
    const handle = (ref: Record<string, unknown>) => ({
      id: String(ref.id || "") || undefined,
      name: String(ref.name || "") || undefined,
      storageKey: String(ref.storageKey || "") || undefined,
      url: String(ref.url || "") || undefined,
      mimeType: String(ref.mimeType || "") || undefined,
    });
    return {
      mode: "video",
      model: selectedModel,
      projectId,
      nodeId: String(source.id || ""),
      prompt: sanitizeCanvasPrompt(String(op.prompt || metadata.prompt || metadata.composerContent || "")),
      references: refs.filter((ref) => String(ref.type || "image") === "image").map(handle),
      videoReferences: refs.filter((ref) => String(ref.type || "") === "video").map(handle),
      size: String(op.size || metadata.size || "") || undefined,
      seconds: String(op.seconds || metadata.seconds || "") || undefined,
      resolution: String(op.resolution || metadata.vquality || "") || undefined,
      params,
      clientTaskId: String(op.idempotencyKey || `canvas-${crypto.randomUUID()}`),
    };
  }
  const paths = await Promise.all(
    refs.map(
      async (ref): Promise<Record<string, unknown> & { path: string }> => {
        const value = String(ref.storageKey || ref.url || "");
        return {
          ...ref,
          path: value ? await backend.runtimeMediaPath(value) : "",
        };
      },
    ),
  );
  const images = paths
    .filter((ref) => String(ref.type || "image") === "image" && ref.path)
    .map((ref) => ref.path);
  const videos = paths
    .filter((ref) => String(ref.type || "") === "video" && ref.path)
    .map((ref) => ref.path);
  const audios = paths
    .filter((ref) => String(ref.type || "") === "audio" && ref.path)
    .map((ref) => ref.path);
  const previousIndex = Math.max(
    0,
    segments.findIndex(
      (item) => String(item.id || "") === String(segment.id || ""),
    ) - 1,
  );
  const previous =
    previousIndex >= 0 ? String(segments[previousIndex]?.result || "") : "";
  const previousVideo = previous
    ? await backend.runtimeMediaPath(previous)
    : "";
  const params: Record<string, unknown> = {
    ...recordOf(metadata.comfyParams),
    ...metadata,
    ...segment,
    ...recordOf(op.params),
    modelName: String(
      segment.modelName ||
        metadata.modelName ||
        metadata.minimaxBaseModel ||
        "",
    ),
    canvasBinding: { projectId, nodeId: String(source.id || ""), segmentId },
  };
  for (const key of [
    "segments",
    "refs",
    "refItems",
    "result",
    "results",
    "content",
    "url",
    "storageKey",
  ])
    delete params[key];
  return {
    mode: "video",
    model: "minimax-h3:video",
    preset: "minimax-h3",
    projectId,
    nodeId: String(source.id || ""),
    segmentId,
    input: {
      prompt: String(op.prompt || segment.prompt || metadata.prompt || ""),
      references: images,
      video: videos[0],
      audios,
      ...(previousVideo ? { previousVideo } : {}),
    },
    params,
    idempotencyKey: String(
      op.idempotencyKey || `canvas-${crypto.randomUUID()}`,
    ),
  };
}

async function applyNodeFactoryDefaults(
  input: Record<string, unknown>,
  backend: ReturnType<typeof createBackendClient>,
) {
  if (!isH3NodeType(input.nodeType)) return input;
  const defaults = await backend.getH3Defaults();
  const metadata = recordOf(input.metadata);
  // 默认参数里的 layout 是「设为默认参数」一并保存的布局快照：
  // 节点宽高在这里消费，各模块区域宽高交给节点工厂写进 metadata。
  const layout = readH3Layout(defaults.layout);
  return {
    ...input,
    width: input.width ?? layout.width ?? 1960,
    height: input.height ?? layout.height ?? 1080,
    metadata: createH3NodeMetadata(defaults, metadata, layout.panes),
  };
}

async function applyGenerationDefaults(
  name: ToolName,
  input: Record<string, unknown>,
  backend: ReturnType<typeof createBackendClient>,
  cachedModel?: string,
) {
  if (input.model) return input;
  const generateNow = name.startsWith("canvas_generate_");
  const namedMode = generateNow ? name.replace("canvas_generate_", "") : "";
  const autoRun =
    generateNow ||
    ((name === "canvas_create_generation_flow" ||
      name === "canvas_create_config_node") &&
      input.autoRun === true);
  if (!autoRun) return input;
  const mode = String(namedMode || input.mode || "image") as
    | "text"
    | "image"
    | "video"
    | "audio";
  const aiConfig = cachedModel
    ? undefined
    : await backend.getAiConfig();
  const key = `${mode}Model`;
  const fallback = mode === "image" || mode === "text" ? aiConfig?.model : "";
  const model = String(cachedModel || aiConfig?.[key] || fallback || "").trim();
  if (!model)
    throw new Error(
      `没有配置默认${generationModeLabel(mode)}模型；请显式传 model 或先在模型设置中配置`,
    );
  return { ...input, model };
}

function generationModeLabel(mode: string) {
  return mode === "text"
    ? "文本"
    : mode === "video"
      ? "视频"
      : mode === "audio"
        ? "音频"
        : "图片";
}

export function buildCanvasImageRequest(
  source: Record<string, unknown>,
  project: Record<string, unknown>,
  op: Record<string, unknown>,
  model: string,
): CanvasImageGenerationInput {
  const metadata = recordOf(source.metadata);
  const incomingConnections = connectionsOf(project).filter(
    (connection) => String(connection.toNodeId) === String(source.id),
  );
  const connectedTextPrompts = incomingConnections.flatMap((connection) => {
    const node = nodesOf(project).find(
      (item) => String(item.id) === String(connection.fromNodeId),
    );
    if (!node || String(node.type) !== "text") return [];
    const textMetadata = recordOf(node.metadata);
    const content = String(textMetadata.content || "").trim();
    return content ? [content] : [];
  });
  const rawPrompt = sanitizeCanvasPrompt(
    String(
      op.prompt ||
        connectedTextPrompts.join("\n\n") ||
        metadata.composerContent ||
        metadata.prompt ||
        "",
    ),
  );
  const nodes = nodesOf(project);
  const nodeById = new Map(nodes.map((item) => [String(item.id), item]));
  const referencedIds = new Set<string>();
  const explicitReferenceIds = Array.isArray(op.referenceNodeIds)
    ? op.referenceNodeIds.map(String)
    : [];
  // MCP callers may explicitly name image or character nodes. Character nodes
  // are asset containers; expand them to their primary character image before
  // routing so the workflow sees a real image reference.
  for (const id of explicitReferenceIds) referencedIds.add(id);
  for (const match of rawPrompt.matchAll(/@\[node:([^\]]+)\]/g))
    referencedIds.add(match[1]);
  for (const connection of incomingConnections) {
    const node = nodeById.get(String(connection.fromNodeId));
    if (node && ["image", "character", "scene", "prop"].includes(effectiveCanvasNodeType(node)))
      referencedIds.add(String(node.id));
  }
  if (
    String(source.type) === "image" &&
    (metadata.content || metadata.url || metadata.storageKey)
  )
    referencedIds.add(String(source.id));

  const prompt = rawPrompt
    .replace(/@\[node:([^\]]+)\]/g, (_token, id: string) => {
      const node = nodeById.get(id);
      return node && String(node.type) === "text"
        ? String(recordOf(node.metadata).content || "")
        : "";
    })
    .trim();
  if (!prompt) throw new Error("画布图片提示词为空");

  const addedReferenceIds = new Set<string>();
  const references = [...referencedIds].flatMap((id) => {
    const node = nodeById.get(id);
    if (!node) return [];
    return resolveCanvasImageReferenceNode(node, source, addedReferenceIds);
  });
  const params = {
    ...recordOf(metadata.params || metadata.customFieldValues),
    ...recordOf(op.params),
  };
  const size = normalizeGptImageSize(metadata.size, model);
  const [width, height] = size.split("x").map(Number);
  return {
    projectId: String(project.id || "") || undefined,
    nodeId: String(source.id || "") || undefined,
    referenceNodeIds: explicitReferenceIds.length ? explicitReferenceIds : undefined,
    model,
    prompt,
    references,
    size,
    width,
    height,
    quality: String(metadata.quality || "auto"),
    count: Math.max(1, Math.min(4, Number(metadata.count || 1))),
    params,
    clientTaskId: String(op.idempotencyKey || `canvas-${crypto.randomUUID()}`),
    resultPolicy:
      String(op.resultPolicy || "replace-active") === "append"
        ? "append"
        : "replace-active",
  };
}

function buildCanvasTextRequest(
  source: Record<string, unknown>,
  project: Record<string, unknown>,
  op: Record<string, unknown>,
  model: string,
): CanvasTextGenerationInput {
  // 文本反推与图片生成使用同一套 @节点替换和参考图解析，避免 MCP 与网页端对图谱产生两种解释。
  const compiled = buildCanvasImageRequest(source, project, op, model);
  const metadata = recordOf(source.metadata);
  return {
    projectId: compiled.projectId,
    nodeId: compiled.nodeId,
    model,
    prompt: compiled.prompt,
    references: compiled.references,
    count: Math.max(
      1,
      Math.min(4, Number(metadata.textCount || metadata.count || 1)),
    ),
    params: {
      ...(compiled.params || {}),
      ...(metadata.reasoningEffort
        ? { reasoningEffort: metadata.reasoningEffort }
        : {}),
    },
    clientTaskId: compiled.clientTaskId,
    resultPolicy: compiled.resultPolicy,
  };
}

/**
 * 画布尺寸归一：gpt-image 只认它自己的三个档位（1024x1024 / 1536x1024 / 1024x1536），
 * 而 1536x1024 实际是 3:2——本地引擎/ComfyUI 模型若照搬会把「16:9」画成 3:2，
 * 所以只有 gpt-image 走档位换算，其它模型按真实比例算像素。
 */
function normalizeGptImageSize(value: unknown, model?: unknown) {
  const size = String(value || "1024x1024")
    .trim()
    .toLowerCase();
  if (/^\d+x\d+$/.test(size)) return size;
  const gptImage = /^gpt-image/i.test(String(model || "").trim()) || /(^|[^a-z])gpt-image/i.test(String(model || ""));
  const ratio = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(size);
  if (ratio) {
    if (gptImage) {
      if (size === "16:9") return "1536x1024";
      if (size === "9:16") return "1024x1536";
      return "1024x1024";
    }
    const w = Number(ratio[1]);
    const h = Number(ratio[2]);
    if (w > 0 && h > 0) {
      const shortSide = 1024;
      const longSide = Math.round((shortSide * Math.max(w, h) / Math.min(w, h)) / 16) * 16;
      return w >= h ? `${longSide}x${shortSide}` : `${shortSide}x${longSide}`;
    }
  }
  return "1024x1024";
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 一个工作流可调参数的对外描述：只保留调用方真正需要用来传参的字段。 */
type ModelParamDefinition = {
  id: string;
  label: string;
  type?: string;
  input?: string;
  node?: string;
  prompt?: true;
  required?: true;
  default?: unknown;
  defaultValueLength?: number;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
};

const MEDIA_FIELD_TYPES = new Set(["image", "audio", "video"]);
/** 长文本字段（提示词类）的默认值只回一段预览，否则一个模型的参数清单就能塞满上下文。 */
const FIELD_DEFAULT_PREVIEW = 160;

/**
 * 把工作流字段整理成参数清单。
 * 同名输入（多个节点的 Text1）按前端面板同一规则补「节点.输入」后缀，保证两边看到的是同一个名字。
 */
function summarizeWorkflowFields(fields: WorkflowField[]): ModelParamDefinition[] {
  const counts = new Map<string, number>();
  for (const field of fields) {
    const name = String(field.name || field.input || field.id).trim();
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return fields.map((field) => {
    const base = String(field.name || field.input || field.id).trim();
    const duplicated = (counts.get(base) || 0) > 1;
    const label = duplicated && field.node && field.input ? `${base} · ${field.node}.${field.input}` : base;
    const isPrompt = Boolean(field.isPrompt) || String(field.id).toLowerCase() === "prompt";
    const raw = field.default;
    const preview = typeof raw === "string" && raw.length > FIELD_DEFAULT_PREVIEW
      ? { default: `${raw.slice(0, FIELD_DEFAULT_PREVIEW)}…`, defaultValueLength: raw.length }
      : { default: cleanFieldNumber(raw) };
    return {
      id: field.id,
      label,
      ...(field.type ? { type: String(field.type) } : {}),
      ...(field.input ? { input: String(field.input) } : {}),
      ...(field.node ? { node: String(field.node) } : {}),
      ...(isPrompt ? { prompt: true as const } : {}),
      ...(field.required ? { required: true as const } : {}),
      // 媒体槽位的 default 常常是残留文件名，传回去会被当成已提供的素材，因此一律不返回。
      ...(raw !== undefined && raw !== null && !MEDIA_FIELD_TYPES.has(String(field.type || "")) ? preview : {}),
      ...(typeof field.min === "number" ? { min: cleanFieldNumber(field.min) as number } : {}),
      ...(typeof field.max === "number" ? { max: cleanFieldNumber(field.max) as number } : {}),
      ...(typeof field.step === "number" ? { step: cleanFieldNumber(field.step) as number } : {}),
      ...(Array.isArray(field.options) && field.options.length
        ? { options: field.options.map(String) }
        : {}),
    };
  });
}

/** 0.5000000000000001 这类浮点噪声照原样回给调用方会被当成「要传这个数」，先收敛到有效位。 */
function cleanFieldNumber(value: unknown): unknown {
  if (typeof value !== "number" || !Number.isFinite(value) || Number.isInteger(value)) return value;
  return Number(value.toPrecision(6));
}

/**
 * 把一次运行实际生效的参数写进节点 metadata.comfyParams。
 *
 * 前端设置面板读的是 comfyParams，而 MCP 的 run_generation 参数只挂在 op.params 上，
 * 于是面板永远显示工作流默认值（例如 denoise 0.8，实际跑的是 0.4）。这里把两者对齐：
 * 同批新建的节点补进 add_node 的 metadata；对已有节点的运行则前置一条 update_node 做浅合并。
 */
export function attachGenerationParamsToNodes(
  ops: Array<Record<string, unknown>>,
  nodes: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const mergeParams = (metadata: Record<string, unknown>, params: Record<string, unknown>) => ({
    ...metadata,
    comfyParams: { ...recordOf(metadata.comfyParams), ...params },
  });
  const createdParams = new Map<string, Record<string, unknown>>();
  for (const op of ops) {
    if (op.type !== "add_node") continue;
    const params = recordOf(recordOf(op.metadata).params);
    if (Object.keys(params).length) createdParams.set(String(op.id || ""), params);
  }
  const patched = ops.map((op) => {
    if (op.type !== "add_node") return op;
    const params = createdParams.get(String(op.id || ""));
    return params ? { ...op, metadata: mergeParams(recordOf(op.metadata), params) } : op;
  });
  const alreadyWritten = new Set(
    patched
      .filter((op) => op.type === "update_node" && Object.hasOwn(recordOf(op.metadata), "comfyParams"))
      .map((op) => String(op.id || "")),
  );
  const prepended: Array<Record<string, unknown>> = [];
  for (const op of patched) {
    if (op.type !== "run_generation") continue;
    const nodeId = String(op.nodeId || "");
    const params = recordOf(op.params);
    if (!nodeId || !Object.keys(params).length) continue;
    if (createdParams.has(nodeId) || alreadyWritten.has(nodeId)) continue;
    const node = nodes.find((item) => String(item.id || "") === nodeId);
    if (!node) continue;
    prepended.push({ type: "update_node", id: nodeId, metadata: mergeParams(recordOf(node.metadata), params) });
    alreadyWritten.add(nodeId);
  }
  return prepended.length ? [...prepended, ...patched] : patched;
}

/** 单次等待的默认时长。实测 agent 一直在手传 60 秒，说明这才是真实节奏；
 *  统一到一处，避免 schema 描述、实现和 SOP 各写一个值。 */
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;

async function waitForCanvasTasks(
  backend: ReturnType<typeof createBackendClient>,
  taskIds: string[],
  input: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (!taskIds.length) return { timedOut: false, pendingTaskIds: [], elapsedMs: 0, pollCount: 0, eventCount: 0, waitMode: "none", summary: { total: 0, complete: 0, needsAction: 0, workflowComplete: 0, byStatus: {} }, tasks: [] };
  const timeoutMs = Math.max(
    1000,
    Math.min(1_800_000, Number(input.timeoutMs || DEFAULT_WAIT_TIMEOUT_MS)),
  );
  const pollMs = Math.max(250, Math.min(10_000, Number(input.pollMs || 2_000)));
  const startedAt = performance.now();
  const deadlineAt = startedAt + timeoutMs;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(new Error("MCP 等待期限已到")), timeoutMs);
  const expired = () => deadlineController.signal.aborted || performance.now() >= deadlineAt;
  const waitSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
  const terminal = new Set(["succeeded", "failed", "cancelled", "completed", "missing", "awaiting_confirmation"]);
  let pollCount = 1;
  let eventCount = 0;
  let waitMode = "poll";
  let tasks: Array<Record<string, unknown>> = [];
  // 首次快照命中数：区分「任务未创建」与「部分缺失导致退化」的依据，供 7 天复测归因。
  let firstSnapshotObserved = 0;
  try {
    throwIfMcpCancelled(signal);
    const initial = (await listTasksFromBackend(backend, { taskIds, limit: taskIds.length }, waitSignal)).tasks;
    firstSnapshotObserved = initial.length;
    const initialById = new Map(initial.map((task) => [String(task.taskId || ""), task]));
    tasks = taskIds.map((taskId) => initialById.get(taskId) || { taskId, status: "missing", progress: 0, outputs: [], error: "任务不存在或已被清理" });
    if (initial.length > 0) {
      // 单条 taskId 不在快照里（刚提交、刚被清理）时，过去会整批放弃 SSE 退化成轮询。
      // 现在只把缺失的那几条标成 missing，其余任务继续走事件流。
      const missing = taskIds.filter(taskId => !initialById.has(taskId)).map(taskId => ({ taskId, status: "missing", progress: 0, outputs: [], error: "任务不存在或已被清理" }));
      const eventResult = await waitForH3TaskEvents(backend, taskIds, [...initial, ...missing], deadlineAt, waitSignal, signal);
      if (eventResult.connected) {
        tasks = eventResult.tasks;
        eventCount = eventResult.eventCount;
        waitMode = eventResult.usedStream ? (missing.length ? "sse-partial" : "sse") : "snapshot";
      } else waitMode = "poll-fallback";
    }
  } catch (error) {
    if (signal?.aborted || !deadlineController.signal.aborted) {
      clearTimeout(deadlineTimer);
      throw error;
    }
    if (!tasks.length) tasks = taskIds.map(taskId => ({ taskId, status: "running", progress: 0, outputs: [] }));
  }
  try {
  for (;;) {
    throwIfMcpCancelled(signal);
    if ((!tasks.length || !tasks.every((task) => terminal.has(String(task.status)))) && !expired()) {
      if (tasks.length) pollCount += 1;
      const result = await listTasksFromBackend(backend, { taskIds, limit: taskIds.length }, waitSignal).catch(error => {
        if (deadlineController.signal.aborted && !signal?.aborted) return null;
        throw error;
      });
      if (result) {
        const snapshots = new Map(result.tasks.map((task) => [String(task.taskId || ""), task]));
        tasks = taskIds.map((taskId) => snapshots.get(taskId) || { taskId, status: "missing", progress: 0, outputs: [], error: "任务不存在或已被清理" });
      } else if (!tasks.length) tasks = taskIds.map(taskId => ({ taskId, status: "running", progress: 0, outputs: [] }));
    }
    const complete = taskIds.length > 0 && tasks.length === taskIds.length && tasks.every((task) => terminal.has(String(task.status)));
    const elapsedMs = Math.floor(performance.now() - startedAt);
    if (complete || expired()) {
      const pendingTaskIds = tasks
        .filter((task) => !terminal.has(String(task.status)))
        .map((task) => String(task.taskId || ""))
        .filter(Boolean);
      const completeCount = tasks.filter((task) => terminal.has(String(task.status))).length;
      // 进度比例让「还要不要再等一次」可判定，不必 wait → get_batch → wait 来回问。
      const progress = {
        complete: completeCount,
        total: tasks.length,
        ratio: tasks.length ? Number((completeCount / tasks.length).toFixed(3)) : 0,
        pending: pendingTaskIds.length,
      };
      const receipt = {
        timedOut: !complete,
        pendingTaskIds,
        progress,
        canKeepWaiting: pendingTaskIds.length > 0,
        elapsedMs,
        pollCount,
        eventCount,
        waitMode,
        firstSnapshotObserved,
        summary: {
          total: tasks.length,
          complete: completeCount,
          needsAction: tasks.filter((task) => task.status === "awaiting_confirmation").length,
          workflowComplete: tasks.filter((task) => ["succeeded", "failed", "cancelled", "completed", "missing"].includes(String(task.status))).length,
          byStatus: tasks.reduce<Record<string, number>>((counts, task) => {
            const status = String(task.status || "unknown");
            counts[status] = (counts[status] || 0) + 1;
            return counts;
          }, {}),
        },
        ...(tasks.some((task) => task.status === "awaiting_confirmation")
          ? { next: h3ConfirmationSuggestion(tasks.find((task) => task.status === "awaiting_confirmation")!) }
          : pendingTaskIds.length ? { next: waitTasksAction(pendingTaskIds) } : {}),
        tasks,
      };
      // P7b：同一次等待顺带给出折叠视图，提交工具与 canvas_wait_tasks 共用同一份计算。
      return { ...receipt, ...foldWaitFields(receipt) };
    }
    if (waitMode === "sse") waitMode = "poll-fallback";
    await delayWithMcpSignal(Math.min(pollMs, Math.max(1, timeoutMs - elapsedMs)), waitSignal).catch(error => {
      if (deadlineController.signal.aborted && !signal?.aborted) return;
      throw error;
    });
  }
  } finally { clearTimeout(deadlineTimer); }
}

const WAIT_TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "completed", "missing", "awaiting_confirmation"]);

/**
 * 等待折叠视图（P7b）：把一批任务收敛成「成了什么、卡了什么、还差什么」。
 *
 * 目的：让「提交 → 逐个查 → 再核验」变成一次调用一轮推理。产物规格直接取
 * 任务已有的 outputs（归档时已写入宽高时长），不额外 probe。
 */
function foldWaitFields(wait: Record<string, unknown>) {
  const tasks = Array.isArray(wait.tasks) ? wait.tasks.map(recordOf) : [];
  // 规格来自任务自身已经算好的 specification（实测宽高由归档时的 probe 写入），
  // 这里只做透传与压缩，不再额外 probe 一次。
  const compactSpecification = (task: Record<string, unknown>) => {
    const spec = recordOf(task.specification);
    if (!spec.status) return undefined;
    const measured = recordOf(spec.measured);
    return {
      status: spec.status,
      ...(typeof measured.width === "number" ? { width: measured.width } : {}),
      ...(typeof measured.height === "number" ? { height: measured.height } : {}),
      ...(Array.isArray(spec.issues) && spec.issues.length ? { issueCount: spec.issues.length } : {}),
    };
  };
  const outputs = tasks.flatMap((task) => {
    const specification = compactSpecification(task);
    return (Array.isArray(task.outputs) ? task.outputs.map(recordOf) : []).map((item) => {
      const width = typeof item.width === "number" ? item.width : specification?.width;
      const height = typeof item.height === "number" ? item.height : specification?.height;
      return {
        taskId: String(task.taskId || ""),
        ...(typeof item.storageKey === "string" ? { storageKey: item.storageKey } : {}),
        ...(typeof width === "number" ? { width } : {}),
        ...(typeof height === "number" ? { height } : {}),
        ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
        ...(specification ? { specification } : {}),
      };
    });
  });
  const blocked = tasks
    .filter((task) => ["failed", "cancelled", "missing"].includes(String(task.status)))
    .map((task) => {
      const failure = recordOf(task.failure);
      return {
        taskId: String(task.taskId || ""),
        status: String(task.status || ""),
        // 分级来自 P7a：调用方据此判断该修环境、改输入，还是干脆别重提。
        code: String(failure.code || "TASK_FAILED"),
        ...(typeof failure.scope === "string" ? { scope: failure.scope } : {}),
        ...(typeof failure.doNotRetry === "boolean" ? { doNotRetry: failure.doNotRetry } : {}),
        ...(task.error ? { error: String(task.error).slice(0, 400) } : {}),
      };
    });
  const pending = tasks.filter((task) => !WAIT_TERMINAL_STATUSES.has(String(task.status))).map((task) => String(task.taskId || "")).filter(Boolean);
  const needsConfirmation = tasks.filter((task) => task.status === "awaiting_confirmation").map((task) => String(task.taskId || "")).filter(Boolean);
  const status = pending.length
    ? wait.timedOut ? "timeout" : "pending"
    : blocked.length ? "partial"
      : needsConfirmation.length ? "needs_confirmation"
        : "succeeded";
  return { status, outputs, pending, blocked, ...(needsConfirmation.length ? { needsConfirmation } : {}) };
}

/** 提交类工具回执里属于「本次提交的任务」。插件 H3 批量运行返回的是单个父任务摘要（id/kind/status）。 */
function taskIdsOfSubmission(value: Record<string, unknown>) {
  const ids = new Set<string>();
  const push = (id: unknown) => { const text = String(id || "").trim(); if (text) ids.add(text); };
  if (Array.isArray(value.taskIds)) value.taskIds.forEach(push);
  push(value.taskId);
  if (Array.isArray(value.directTasks)) value.directTasks.forEach((task) => push(recordOf(task).taskId));
  if (typeof value.kind === "string" && typeof value.status === "string") push(value.id);
  return [...ids];
}

/** 提交类工具：waitForCompletion=true 时内部等到终态，一次返回折叠回执（提交 + 等 + 核验一步到位）。
 *  只收录声明了该参数的工具，避免参数被 schema 静默丢弃后「看起来支持、其实没等」。 */
const WAIT_FOLD_TOOLS = new Set([
  "canvas_generate_image", "canvas_generate_image_batch", "h3_run_all_clips",
]);

async function applyWaitFold(
  backend: ReturnType<typeof createBackendClient>,
  name: string,
  input: Record<string, unknown>,
  value: unknown,
  signal?: AbortSignal,
) {
  if (input.waitForCompletion !== true || !WAIT_FOLD_TOOLS.has(name)) return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const taskIds = taskIdsOfSubmission(value as Record<string, unknown>);
  if (!taskIds.length) return value;
  const wait = await waitForCanvasTasks(backend, taskIds, input, signal);
  return { ...(value as Record<string, unknown>), taskIds, wait };
}

async function waitForH3TaskEvents(
  backend: ReturnType<typeof createBackendClient>, taskIds: string[], initial: Array<Record<string, unknown>>, deadlineAt: number, externalSignal: AbortSignal, callerSignal?: AbortSignal,
) {
  const terminal = new Set(["succeeded", "failed", "cancelled", "completed", "missing", "awaiting_confirmation"]);
  const tasks = new Map(initial.map((task) => [String(task.taskId || ""), task]));
  if ([...tasks.values()].every((task) => terminal.has(String(task.status)))) return { tasks: taskIds.map((id) => tasks.get(id)!), connected: true, eventCount: 0, usedStream: false };
  if (deadlineAt <= performance.now()) return { tasks: [], connected: false, eventCount: 0 };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, externalSignal]);
  let eventCount = 0;
  let cursor: string | undefined;
  let reconnects = 0;
  try {
    let stream = backend.streamEvents(signal);
    const first = await withMcpTimeout(stream.next(), 10_000);
    if (!first || first.done || first.value.type !== "events.sync") throw new Error("SSE sync missing");
    // Subscribe first, then re-read exact task IDs to close the completion race.
    const fresh = (await listTasksFromBackend(backend, { taskIds }, signal)).tasks;
    for (const task of fresh) tasks.set(String(task.taskId || ""), task);
    const idleRefreshMs = 5_000;
    let pending: ReturnType<typeof stream.next> | undefined;
    while (![...tasks.values()].every((task) => terminal.has(String(task.status))) && performance.now() < deadlineAt) {
      throwIfMcpCancelled(externalSignal);
      // 只在剩余窗口内能等满一次静默期时启动回查计时。最后一段由总截止信号中止，
      // 避免两个计时器在截止点竞争，误发一次快照读取并覆盖刚收到的进度。
      pending ??= stream.next().catch(() => ({ done: true as const, value: {} as Record<string, unknown> }));
      const next = deadlineAt - performance.now() > idleRefreshMs
        ? await withMcpTimeout(pending, idleRefreshMs)
        : await pending;
      if (signal.aborted) break;
      if (next === null) {
        if (performance.now() >= deadlineAt) break;
        // Promise.race 不会取消 next()；回查后继续等同一次读取，否则会吞掉第一条事件。
        // 不在事件流覆盖范围内的任务（画布图片/视频子任务）不会推 `task.*` 事件。
        // 此处若不主动回查，会一直挂到 deadline，表现为「任务早已完成但等待等满窗口」。
        const snapshots = (await listTasksFromBackend(backend, { taskIds, limit: taskIds.length }, signal).catch(() => null))?.tasks;
        if (snapshots) for (const task of snapshots) tasks.set(String(task.taskId || ""), task);
        if ([...tasks.values()].every((task) => terminal.has(String(task.status)))) break;
        continue;
      }
      pending = undefined;
      if (next.done) {
        if (reconnects++ > 0 || !cursor) throw new Error("SSE disconnected");
        stream = backend.streamEvents(signal, cursor);
        const resumed = await stream.next();
        if (resumed.done || resumed.value.type !== "events.sync") throw new Error("SSE replay failed");
        cursor = String(resumed.value.id || cursor);
        const recovered = (await listTasksFromBackend(backend, { taskIds }, signal)).tasks;
        for (const task of recovered) tasks.set(String(task.taskId || ""), task);
        continue;
      }
      const event = next.value;
      cursor = String(event.id || cursor || "") || undefined;
      if (!String(event.type || "").startsWith("task.")) continue;
      eventCount++;
      if (!taskIds.includes(String(event.entityId || ""))) continue;
      const payload = recordOf(event.payload);
      const current = tasks.get(String(event.entityId || ""));
      const incomingAt = Date.parse(String(payload.updatedAt || ""));
      const currentAt = Date.parse(String(current?.updatedAt || ""));
      if (current && ["queued", "running"].includes(String(payload.status || "")) && typeof payload.progress === "number" && Number.isFinite(payload.progress)
          && Number.isFinite(incomingAt) && (!Number.isFinite(currentAt) || incomingAt > currentAt)) {
        tasks.set(String(event.entityId), { ...current, status: payload.status, progress: payload.progress, updatedAt: payload.updatedAt });
      }
      if (!terminal.has(String(payload.status || "")) && !["task.completed", "task.failed"].includes(String(event.type))) continue;
      const snapshots = (await listTasksFromBackend(backend, { taskIds, limit: taskIds.length }, signal)).tasks;
      for (const task of snapshots) tasks.set(String(task.taskId || ""), task);
    }
    controller.abort();
    return { tasks: taskIds.map((id) => tasks.get(id) || { taskId: id, status: "missing", progress: 0, outputs: [], error: "任务不存在或已被清理" }), connected: true, eventCount, usedStream: true };
  } catch (error) {
    controller.abort();
    if (callerSignal?.aborted) throw callerSignal.reason || error;
    if (externalSignal.aborted) return { tasks: taskIds.map(id => tasks.get(id)!), connected: true, eventCount, usedStream: true };
    return { tasks: [], connected: false, eventCount };
  }
}

async function withMcpTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function throwIfMcpCancelled(signal?: AbortSignal) {
  if (!signal?.aborted) return;
  throw Object.assign(signal.reason instanceof Error ? signal.reason : new Error("MCP 调用已取消"), { code: "MCP_CALL_CANCELLED" });
}

function delayWithMcpSignal(timeoutMs: number, signal?: AbortSignal) {
  if (!signal) return new Promise<void>(resolve => setTimeout(resolve, timeoutMs));
  throwIfMcpCancelled(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, timeoutMs);
    const onAbort = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); reject(Object.assign(new Error("MCP 调用已取消"), { code: "MCP_CALL_CANCELLED" })); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function listTasksFromBackend(
  backend: ReturnType<typeof createBackendClient>,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const taskId = typeof input.taskId === "string" ? input.taskId : "";
  const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map(String).filter(Boolean) : [];
  const source = (
    taskId
      ? [await getTaskForQuery(backend, taskId)]
      : await backend.listTasks({
          taskIds: taskIds.length ? taskIds : undefined,
          scope: ["all", "canvas", "image", "video"].includes(
            String(input.scope || "all"),
          )
            ? (String(input.scope || "all") as
                | "all"
                | "canvas"
                | "image"
                | "video")
            : "all",
          projectId:
            typeof input.projectId === "string" ? input.projectId : undefined,
          nodeIds: Array.isArray(input.nodeIds)
            ? input.nodeIds.map(String)
            : undefined,
          segmentIds: Array.isArray(input.segmentIds)
            ? input.segmentIds.map(String)
            : undefined,
        }, signal)
  ) as Array<{
    id?: string;
    kind: string;
    input?: Record<string, unknown>;
    params?: Record<string, unknown>;
    status: string;
    progress: number;
    result?: unknown;
    error?: string | null;
    createdAt: string;
    updatedAt: string;
    executor?: string;
    model?: string;
    projectId?: string;
    nodeId?: string;
    segmentId?: string;
  }>;
  const nodeIds = new Set(
    Array.isArray(input.nodeIds) ? input.nodeIds.map(String) : [],
  );
  const segmentIds = new Set(
    Array.isArray(input.segmentIds) ? input.segmentIds.map(String) : [],
  );
  const projectId = String(input.projectId || "");
  const scope = String(input.scope || "all");
  const exactTaskQuery = Boolean(taskId || taskIds.length);
  const tasks = source
    .filter((task): task is NonNullable<typeof task> => Boolean(task))
    .filter((task) => {
      if (taskIds.length && !taskIds.includes(String(task.id || ""))) return false;
      if (taskId && task.id !== taskId) return false;
      const taskInput = task.input || {};
      const params = task.params || {};
      const taskProjectId = String(
        task.projectId || taskInput.projectId || params.projectId || "",
      );
      const taskNodeId = String(
        task.nodeId || taskInput.nodeId || params.nodeId || "",
      );
      const taskSegmentId = String(
        task.segmentId || taskInput.segmentId || params.segmentId || "",
      );
      const taskExecutor = String(task.executor || params.executor || "");
      const taskModel = String(
        task.model || params.model || params.modelName || taskInput.model || "",
      );
      if (!exactTaskQuery && projectId && taskProjectId !== projectId) return false;
      if (!exactTaskQuery && nodeIds.size && !nodeIds.has(taskNodeId)) return false;
      if (!exactTaskQuery && segmentIds.size && !segmentIds.has(taskSegmentId)) return false;
      if (!exactTaskQuery && scope === "canvas" && !taskProjectId) return false;
      if (
        !exactTaskQuery &&
        scope === "image" &&
        !/image/i.test(`${task.kind} ${taskExecutor} ${taskModel}`)
      )
        return false;
      if (
        !exactTaskQuery &&
        scope === "video" &&
        !/video|h3/i.test(`${task.kind} ${taskExecutor} ${taskModel}`)
      )
        return false;
      return true;
    })
    .slice(0, exactTaskQuery ? Math.max(1, taskIds.length) : Math.max(1, Math.min(500, Number(input.limit || 5))))
    .map(toCanvasTask);
  return { tasks };
}

async function getTaskForQuery(
  backend: ReturnType<typeof createBackendClient>,
  taskId: string,
) {
  try {
    return (await backend.getTask(taskId, "receipt")).task;
  } catch (error) {
    const details = backendErrorInfo(error);
    const missing =
      details.code === "TASK_NOT_FOUND" ||
      (details.status === 404 && /task not found|任务不存在/i.test(safeErrorMessage(error))) ||
      /task not found|任务不存在/i.test(safeErrorMessage(error));
    if (missing) return null;
    throw error;
  }
}

function toCanvasTask(task: {
  id?: string;
  kind: string;
  input?: Record<string, unknown>;
  params?: Record<string, unknown>;
  status: string;
  progress: number;
  result?: unknown;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
  parentTaskId?: string;
  projectId?: string;
  nodeId?: string;
  segmentId?: string;
  executor?: string;
  model?: string;
  outputs?: Array<Record<string, unknown>>;
}) {
  const input = task.input || {};
  const params = task.params || {};
  const binding =
    params.canvasBinding && typeof params.canvasBinding === "object"
      ? (params.canvasBinding as Record<string, unknown>)
      : {};
  const result =
    task.result && typeof task.result === "object"
      ? (task.result as Record<string, unknown>)
      : {};
  return {
    taskId: String(task.id || ""),
    kind: String(task.kind || ""),
    parentTaskId:
      task.parentTaskId ||
      (typeof params.parentTaskId === "string"
        ? params.parentTaskId
        : undefined),
    projectId:
      task.projectId ||
      String(input.projectId || params.projectId || binding.projectId || "") ||
      undefined,
    nodeId:
      task.nodeId ||
      String(input.nodeId || params.nodeId || binding.nodeId || "") ||
      undefined,
    segmentId:
      task.segmentId ||
      String(input.segmentId || params.segmentId || binding.segmentId || "") ||
      undefined,
    executor:
      task.executor ||
      String(
        params.executor ||
          (task.kind.startsWith("comfyui:") ? "comfy" : task.kind),
      ),
    model:
      task.model ||
      String(params.model || params.modelName || input.model || "") ||
      undefined,
    status: task.status,
    ...(task.kind === "canvas-h3-run" && task.status === "awaiting_confirmation" ? {
      phase: "confirmation",
      confirmation: {
        revision: Number(recordOf(result.confirmation).revision || 0),
        pending: (Array.isArray(recordOf(result.confirmation).pending) ? recordOf(result.confirmation).pending as Array<Record<string, unknown>> : []).map((item) => ({
          nodeId: String(item.nodeId || ""), segmentId: String(item.segmentId || ""),
          firstPassFingerprint: String(item.firstPassFingerprint || ""), firstPassResult: String(item.firstPassResult || ""), firstPassStorageKey: String(item.firstPassStorageKey || ""),
        })),
      },
    } : {}),
    progress: Number(task.progress || 0),
    outputs: Array.isArray(task.outputs)
      ? task.outputs
      : Array.isArray(result.media)
        ? result.media
        : Array.isArray(result.images)
          ? result.images
          : [],
    error: task.error || undefined,
    // 规格核对结果（archive 时 probe 得出）随任务回执透传，模型不必再单独核验一次。
    ...(result.specification && typeof result.specification === "object" ? { specification: result.specification } : {}),
    // P7a：失败任务带上结构化分级。调用方读到 status=failed 时先看 scope，
    // 别再把「ffprobe 缺失」当成「内容不合规」去改提示词重提。
    ...(task.status === "failed" || (task.status === "cancelled" && result.submissionReviewDisposition === "archived_unverified")
      ? failureOfTask(task.error, task.id) : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/** 任务失败的分级回执。识别不出原因时给 TASK_FAILED/transient，不臆断为内容问题。 */
function failureOfTask(error: string | null | undefined, taskId?: string) {
  const failure = taskFailureDisposition(error);
  if (failure?.code === "ENGINE_VIDEO_STATUS_UNVERIFIED" && failure.fix && taskId)
    return { failure: { ...failure, fix: { ...failure.fix, input: { taskId } } } };
  return failure ? { failure } : {};
}

async function inspectCanvasContext(
  config: ResolvedConfig,
  backend: ReturnType<typeof createBackendClient>,
  state: McpSessionState,
  input: Record<string, unknown>,
  getBrowserActiveProjectId?: BrowserActiveProjectResolver,
) {
  const projects = await fetchCanvasProjects(config, undefined, { summary: true });
  const requestedId = String(input.projectId || "");
  if (
    !requestedId &&
    state.activeProjectSource === "automatic" &&
    projects.length !== 1 &&
    !String(getBrowserActiveProjectId?.() || "").trim()
  ) {
    state.activeProjectId = null;
    state.activeProjectSource = "browser";
  }
  const target = resolveMcpProjectId(state, requestedId, getBrowserActiveProjectId);
  const selectedId = target.projectId;
  let project = selectedId
    ? projects.find((item) => item.id === selectedId)
      : projects.length === 1
        ? projects[0]
        : undefined;
  if (requestedId && !project) throw new Error(`画布不存在: ${requestedId}`);
  if (selectedId && !project && !requestedId) {
    state.activeProjectId = null;
    state.activeProjectSource = "browser";
    const browserProjectId = String(getBrowserActiveProjectId?.() || "").trim();
    if (browserProjectId) {
      state.activeProjectId = browserProjectId;
      project = projects.find((item) => item.id === browserProjectId);
    }
    if (!project && projects.length === 1) project = projects[0];
  }
  if (!project) {
    return {
      ok: true,
      ready: false,
      currentState: {
        activeProjectId: state.activeProjectId,
        source: state.activeProjectSource,
      },
      projects: projects.map(projectSummary),
      suggestedAction: projects.length
        ? {
            tool: "canvas_set_active_project",
            reason: "存在多个画布，需要明确选择操作目标",
          }
        : isToolInProfile(state.profile, "canvas_create_project") ? {
            tool: "canvas_create_project",
            reason: "当前还没有画布",
          } : { action: `当前没有画布；需要创建时使用新的 /mcp?profile=canvas 或 full 连接。当前工具集为 ${state.profile}。` },
    };
  }
  if (!state.activeProjectId && projects.length === 1 && !String(getBrowserActiveProjectId?.() || "").trim()) {
    state.activeProjectId = project.id;
    state.activeProjectSource = "automatic";
  }
  if (input.view === "context") {
    const selection = await fetchCanvasProjectSelection(config, project.id, "summary");
    return { ok: true, ready: true, view: "context", revision: selection.revision,
      currentState: { activeProjectId: state.activeProjectId, targetProjectId: project.id, source: requestedId ? "explicit-input" : target.source, project: projectSummary(project) },
      selection: nodesOf(selection as Record<string, unknown>).map(node => ({ id: String(node.id || ""), type: String(node.type || ""), title: String(node.title || "").slice(0, 240) })) };
  }
  project = await fetchCurrentCanvasProject(config, project.id);
  const projectState = project as Record<string, unknown>;
  const nodes = nodesOf(projectState);
  const selectedIds = new Set(
    Array.isArray(projectState.selectedNodeIds)
      ? projectState.selectedNodeIds.map(String)
      : [],
  );
  const nodeLimit = Math.max(1, Math.min(200, Number(input.nodeLimit || 30)));
  const summaries = nodes.slice(0, nodeLimit).map(nodeSummary);
  const aiConfig = await backend.getAiConfig();
  const models = configuredModels(aiConfig);
  return {
    ok: true,
    ready: true,
    currentState: {
      activeProjectId: state.activeProjectId,
      targetProjectId: project.id,
      source: requestedId ? "explicit-input" : target.source,
      project: projectSummary(project),
    },
    selection: nodes.filter(node => selectedIds.has(String(node.id))).map(nodeSummary),
    nodes: summaries,
    truncated: nodes.length > summaries.length,
    referenceCandidates: summaries.filter((node) => node.type !== "config").map((node) => ({
      id: node.id, type: node.type, title: node.title, storageKey: node.storageKey,
    })),
    generationTargets: summaries.filter(
      (node) => node.generationMode || node.type === "config",
    ).map((node) => ({
      id: node.id, type: node.type, title: node.title,
      generationMode: node.generationMode, model: node.model, status: node.status,
    })),
    capabilities: (["text", "image", "video", "audio"] as const).map(
      (capability) => ({
        capability,
        defaultModel: String(aiConfig[`${capability}Model`] || "") || null,
        models: models.filter((model) => model.capability === capability),
        available: models.some((model) => model.capability === capability),
        tool: `canvas_generate_${capability}`,
      }),
    ),
    suggestedAction: {
      generate: "直接调用 canvas_generate_text/image/video/audio",
      existingNode: "调用 canvas_run_generation",
      task: "生成返回 taskId 后调用 canvas_task_status",
    },
  };
}

function projectSummary(project: CanvasProject) {
  const summary = project as Record<string, unknown>;
  return {
    id: project.id,
    title: project.title,
    revision: Number(project.revision || 0),
    updatedAt: project.updatedAt,
    nodeCount: typeof summary.nodeCount === "number" ? summary.nodeCount : Array.isArray(project.nodes) ? project.nodes.length : 0,
    connectionCount: typeof summary.connectionCount === "number" ? summary.connectionCount : Array.isArray(project.connections)
      ? project.connections.length
      : 0,
  };
}

function nodeSummary(node: Record<string, unknown>) {
  const metadata = recordOf(node.metadata);
  const position = recordOf(node.position);
  return {
    id: String(node.id || ""),
    type: String(node.type || ""),
    title: String(node.title || ""),
    position: { x: Number(position.x || 0), y: Number(position.y || 0) },
    status: String(metadata.status || "") || undefined,
    generationMode:
      String(
        metadata.generationMode ||
          (String(node.type || "").includes("minimax") ? "video" : ""),
      ) || undefined,
    model: String(metadata.model || "") || undefined,
    storageKey: String(metadata.storageKey || "") || undefined,
  };
}

function configuredModels(aiConfig: Record<string, unknown>) {
  const channels = Array.isArray(aiConfig.channels)
    ? aiConfig.channels.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  return channels.flatMap((channel) => {
    const channelId = String(channel.id || "");
    const models = Array.isArray(channel.models)
      ? channel.models.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item),
        )
      : [];
    return models.map((model) => ({
      id: `${channelId}::${String(model.name || "")}`,
      name: String(model.name || ""),
      capability: String(model.capability || "text"),
    }));
  });
}

function summarizeCanvasTasks(
  tasks: ReturnType<typeof toCanvasTask>[],
  query: Record<string, unknown>,
) {
  const counts = tasks.reduce<Record<string, number>>((result, task) => {
    result[task.status] = (result[task.status] || 0) + 1;
    return result;
  }, {});
  return {
    ok: true,
    query: {
      taskId: query.taskId || undefined,
      taskIds: Array.isArray(query.taskIds) && query.taskIds.length ? query.taskIds : undefined,
      projectId: query.projectId || undefined,
      nodeId: query.nodeId || undefined,
    },
    summary: { total: tasks.length, byStatus: counts },
    ...(Array.isArray(query.taskIds) && query.taskIds.length ? { missingTaskIds: query.taskIds.filter(id => !tasks.some(task => task.taskId === id)) } : {}),
    tasks: tasks.map((task) => ({
      ...task,
      suggestedAction:
        task.status === "queued" || task.status === "running"
          ? waitTasksAction([task.taskId])
          : task.status === "awaiting_confirmation"
            ? h3ConfirmationSuggestion(task)
          : task.status === "succeeded"
            ? { tool: "canvas_inspect", input: { projectId: task.projectId } }
            : { action: "检查任务 error 和产物；当前不自动重新提交相同生成请求" },
    })),
  };
}

/** 节点当前生效的媒体键：人物取已选中的那张，场景取场景图。没有可用媒体返回 undefined。 */
function activeMediaKeyOf(node: Record<string, unknown>): string | undefined {
  const metadata = recordOf(node.metadata);
  const images = Array.isArray(metadata.characterImages) ? metadata.characterImages.map(recordOf) : [];
  const primary = Number(metadata.characterPrimaryIndex);
  const chosen = images[Number.isInteger(primary) && primary >= 0 ? primary : 0];
  const sceneImage = recordOf(metadata.sceneImage);
  const key = String(sceneImage.storageKey || (chosen ? chosen.storageKey : "") || metadata.storageKey || "");
  return key || undefined;
}

const CLIP_RUNNING_STATUSES = new Set(["queued", "running", "loading"]);
const CLIP_FAILED_STATUSES = new Set(["failed", "cancelled", "error"]);

type CanvasNextClip = {
  nodeId: string;
  segmentId: string;
  title: string;
  status: string;
  taskId: string;
  taskStatus?: string;
  promptChars: number;
  taskMode: string;
  referenceCount: number;
  characterGroups: number;
  referenceError?: string;
  hasResult: boolean;
  outputState?: import("./canvas/h3-run-planner.js").H3SelectedOutputState;
  firstResultKey?: string;
  outdated: boolean;
  failure?: Record<string, unknown>;
};

/**
 * P7d：阶段级唯一裁决。
 *
 * 一次项目快照 + 至多一次批量任务读取，派生「现在处于哪个阶段、卡在哪、下一步只做什么」。
 * 只给建议，不执行、不提交、不加锁；写入仍走各工具自己的 revision 校验。
 * settled 按当前内容与 revision 派生，不做跨调用持久化 —— 方案 §11 明确不新增状态机，
 * 而同一 revision 下重复调用本来就会得到同一结论，服务端记忆只省算力不换正确性。
 */
async function buildCanvasNext(
  project: Record<string, unknown>,
  outputs: Map<string, CanvasNextClip["outputState"]>,
  input: Record<string, unknown>,
  backend: ReturnType<typeof createBackendClient>,
  signal?: AbortSignal,
) {
  const projectId = String(project.id || "");
  const revision = Number(project.revision || 0);
  const view = input.view === "full" ? "full" : "compact";
  const onlyNodeId = String(input.nodeId || "");
  const nodes = nodesOf(project);
  const h3Nodes = nodes.filter((node) =>
    isH3NodeType(effectiveCanvasNodeType(node))
    && !recordOf(node.metadata).productionArchiveLabel
    && (!onlyNodeId || String(node.id || "") === onlyNodeId));
  if (onlyNodeId && !h3Nodes.length) throw Object.assign(new Error("指定的 H3 节点不在当前画布中，或已归档"), { code: "H3_NODE_MISSING" });
  const characterNodes = nodes.filter((node) => String(node.type || "") === "character");
  const sceneNodes = nodes.filter((node) => String(node.type || "") === "scene");

  const requiredByNode = new Map<string, Set<string>>();
  const clips: CanvasNextClip[] = h3Nodes.flatMap((node) => {
    const metadata = recordOf(node.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments.map(recordOf) : [];
    return segments.map((segment) => {
      const bindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings.map(recordOf) : [];
      const activeBindings = bindings.filter(binding => binding.enabled !== false);
      const groups = Object.values(recordOf(segment.h3CharacterGroups)).map(recordOf);
      const referenceNodes = [
        ...activeBindings.filter(binding => !binding.storageKey).map(binding => String(binding.sourceNodeId || binding.nodeId || "")),
        ...groups.filter(group => group.enabled !== false && Array.isArray(group.outfits) && group.outfits.some(raw => {
          const outfit = recordOf(raw);
          return outfit.enabled !== false && !outfit.storageKey;
        })).map(group => String(group.characterNodeId || "")),
      ];
      const target = `${String(node.id || "")}/${String(segment.id || "")}`;
      for (const nodeId of referenceNodes.filter(Boolean)) {
        const targets = requiredByNode.get(nodeId) || new Set<string>();
        targets.add(target);
        requiredByNode.set(nodeId, targets);
      }
      const resultStorageKey = String(segment.resultStorageKey || "").trim();
      const taskMode = String(segment.taskMode || segment.mode || metadata.taskMode || metadata.mode || "").toLowerCase();
      const { compilation } = compileH3Submission(project, segment, normalizeTaskMode(taskMode));
      const referenceError = compilation.issues.find(issue => issue.severity === "error");
      const outputState = outputs.get(JSON.stringify([String(node.id || ""), String(segment.id || "")]));
      return {
        nodeId: String(node.id || ""),
        segmentId: String(segment.id || ""),
        title: String(segment.title || ""),
        status: String(segment.status || "idle"),
        taskId: String(segment.parentTaskId || segment.runtimeTaskId || ""),
        promptChars: String(segment.prompt || "").trim().length,
        taskMode,
        referenceError: referenceError?.message,
        referenceCount: compilation.references.length,
        characterGroups: Object.keys(recordOf(segment.h3CharacterGroups)).length,
        hasResult: outputState === "current",
        outputState,
        firstResultKey: resultStorageKey || undefined,
        outdated: outputState === "outdated" || segment.inputOutdated === true,
      } satisfies CanvasNextClip;
    });
  });

  // 有任务号才查一次任务表；结果用于纠正节点里可能过期的段状态。
  const taskIds = [...new Set(clips.map((clip) => clip.taskId).filter(Boolean))];
  let missingTaskIds: string[] = [];
  if (taskIds.length) {
    const response = await listTasksFromBackend(backend, { taskIds, projectId, limit: taskIds.length }, signal).catch(() => {
      throwIfMcpCancelled(signal);
      return null;
    });
    const byId = new Map((response?.tasks || []).map((task) => [String(task.taskId || ""), task]));
    missingTaskIds = taskIds.filter(id => !byId.has(id));
    for (const clip of clips) {
      if (!clip.taskId) continue;
      const task = byId.get(clip.taskId);
      if (!task) continue; // A pruned task does not invalidate a verified archived selection.
      clip.taskStatus = String(task.status || "");
      if (recordOf(task.failure).code) clip.failure = recordOf(task.failure);
      if (CLIP_FAILED_STATUSES.has(clip.taskStatus) || clip.taskStatus === "awaiting_confirmation"
          || CLIP_RUNNING_STATUSES.has(clip.taskStatus)) {
        clip.status = clip.taskStatus; // Activity is separate from selected-output evidence.
      }
    }
  }

  const missingReferenced = (candidates: typeof nodes) => candidates
    .map(node => ({ node, nodeId: String(node.id || "") }))
    .filter(({ node, nodeId }) => requiredByNode.has(nodeId) && !activeMediaKeyOf(node))
    .map(({ nodeId }) => nodeId);
  const missingIdentity = missingReferenced(characterNodes);
  const missingScene = missingReferenced(sceneNodes);
  const unusedMissingMedia = [...characterNodes, ...sceneNodes]
    .filter(node => !requiredByNode.has(String(node.id || "")) && !activeMediaKeyOf(node))
    .map(node => String(node.id || ""));
  const noPrompt = clips.filter((clip) => clip.promptChars === 0);
  const noReference = clips.filter(clip => clip.referenceError ||
    (!["t2v", "t2va"].includes(clip.taskMode) && clip.referenceCount === 0));
  const running = clips.filter((clip) => CLIP_RUNNING_STATUSES.has(clip.status));
  const waitingConfirmation = clips.filter((clip) => clip.status === "awaiting_confirmation");
  const failed = clips.filter((clip) => CLIP_FAILED_STATUSES.has(clip.status));
  const outdated = clips.filter((clip) => clip.outdated);

  const stage = !h3Nodes.length
    ? "clip-plan"
    : clips.length && !running.length && !waitingConfirmation.length && !failed.length && !noReference.length && clips.every((clip) => clip.hasResult)
      ? "deliver"
      : missingIdentity.length ? "identity"
        : missingScene.length ? "scene"
          : !clips.length || noPrompt.length || noReference.length ? "clip-plan"
            : "clip-run";

  const blockers: Array<Record<string, unknown>> = [];
  if (missingTaskIds.length) blockers.push({
    code: "TASK_STATUS_UNAVAILABLE", scope: "transient", target: projectId, doNotRetry: false,
    taskIds: missingTaskIds.slice(0, 32), count: missingTaskIds.length,
  });
  for (const nodeId of missingIdentity) {
    blockers.push({
      code: "IDENTITY_MEDIA_MISSING", scope: "input", target: nodeId, affectedClips: [...(requiredByNode.get(nodeId) || [])], doNotRetry: false,
      fix: { summary: "该人物节点没有活动图片；先导入或选定角色图，再看分镜", tool: "canvas_get_state", args: { projectId, nodeIds: [nodeId], projection: "media" } },
    });
  }
  for (const nodeId of missingScene) {
    blockers.push({
      code: "SCENE_MEDIA_MISSING", scope: "input", target: nodeId, affectedClips: [...(requiredByNode.get(nodeId) || [])], doNotRetry: false,
      fix: { summary: "该场景节点没有场景图；先补场景母图", tool: "canvas_get_state", args: { projectId, nodeIds: [nodeId], projection: "media" } },
    });
  }
  if (!h3Nodes.length) {
    blockers.push({
      code: "H3_NODE_MISSING", scope: "input", target: projectId, doNotRetry: true,
      fix: { summary: "画布上还没有 H3 视频节点；先建节点再规划分镜", tool: "canvas_create_node", args: { projectId, nodeType: "minimax-h3:video" } },
    });
  } else if (!clips.length) {
    blockers.push({
      code: "CLIP_NOT_PLANNED", scope: "content", target: String(h3Nodes[0].id || ""), doNotRetry: true,
      fix: { summary: "H3 节点还没有分镜；先用 h3_apply_video_plan 或 h3_prepare_clip 建 Clip", tool: "h3_get_node", args: { projectId, nodeId: String(h3Nodes[0].id || "") } },
    });
  }
  for (const clip of noPrompt) {
    blockers.push({
      code: "PROMPT_MISSING", scope: "content", target: `${clip.nodeId}/${clip.segmentId}`, doNotRetry: true,
      fix: { summary: "该段没有提示词；先读保存字段再写", tool: "h3_get_clip", args: { projectId, nodeId: clip.nodeId, segmentId: clip.segmentId } },
    });
  }
  for (const clip of noReference) {
    blockers.push({
      code: clip.referenceError ? "REFERENCE_INVALID" : "REFERENCE_UNBOUND", scope: "content", target: `${clip.nodeId}/${clip.segmentId}`, doNotRetry: true,
      fix: { summary: clip.referenceError || "该段没有启用的参考，请先绑定参考", tool: "h3_get_clip_references", args: { projectId, nodeId: clip.nodeId, segmentId: clip.segmentId } },
    });
  }
  for (const clip of waitingConfirmation) {
    blockers.push({
      code: "AWAITING_CONFIRMATION", scope: "conflict", target: `${clip.nodeId}/${clip.segmentId}`, doNotRetry: false,
      fix: { summary: "该段等待人工确认；先看一采再由用户决定", tool: "canvas_task_status", args: { taskId: clip.taskId } },
    });
  }
  for (const clip of failed) {
    const failure = clip.failure || {};
    blockers.push({
      code: String(failure.code || "CLIP_TASK_FAILED"), scope: String(failure.scope || "transient"), target: `${clip.nodeId}/${clip.segmentId}`,
      doNotRetry: failure.doNotRetry === true, ...(failure.fix ? { fix: failure.fix } : {}),
      ...(clip.taskId ? { taskId: clip.taskId } : {}),
    });
  }
  for (const clip of outdated) {
    blockers.push({
      code: "CLIP_INPUT_OUTDATED", scope: "content", target: `${clip.nodeId}/${clip.segmentId}`, doNotRetry: true,
      fix: { summary: "该段已跑的输入与当前保存值不一致；按当前值重跑才算数", tool: "h3_preview_run", args: { projectId, nodeId: clip.nodeId, segmentId: clip.segmentId, runFromCurrent: false } },
    });
  }

  // 唯一裁决：优先级从「有人在等」到「该动手做」，只有一个，其余都进 blockers。
  // 任何候选都要能真正执行：拿不到 taskId 的失败段退回去读 Clip，绝不发空参数动作。
  const missing = new Set(missingTaskIds);
  const pending = [...waitingConfirmation, ...running];
  const pendingIds = [...new Set(running.map(clip => clip.taskId).filter(id => id && !missing.has(id)))];
  const [waitBatch] = chunkTaskIds(pendingIds);
  const confirmable = waitingConfirmation.find(clip => clip.taskId && !missing.has(clip.taskId));
  const failedRead = failed.find(clip => clip.taskId && !missing.has(clip.taskId) && !clip.failure);
  const missingReferences = new Set(noReference);
  const ready = clips.find(clip => clip.nodeId && clip.segmentId && !clip.hasResult && clip.promptChars > 0
    && clip.outputState !== "unverified" && !missingReferences.has(clip) && clip.status !== "awaiting_confirmation"
    && !CLIP_RUNNING_STATUSES.has(clip.status) && !CLIP_FAILED_STATUSES.has(clip.status) && !missing.has(clip.taskId));
  const unavailable = clips.find(clip => missing.has(clip.taskId));
  const readClip = (clip: CanvasNextClip, why: string) =>
    ({ tool: "h3_get_clip", args: { projectId, nodeId: clip.nodeId, segmentId: clip.segmentId }, why });
  const decide = () => {
    if (stage === "deliver") return null;
    if (confirmable) return { tool: "canvas_task_status", args: { taskId: confirmable.taskId }, why: "该段等待人工确认，先看一采与确认项" };
    if (waitBatch?.length) return {
      tool: "canvas_wait_tasks", args: { taskIds: waitBatch },
      why: pendingIds.length > waitBatch.length
        ? "先收敛这批原 taskId；结束后再次调用 canvas_next 查看剩余任务，不要重提"
        : "有任务在跑，按原 taskId 收敛，不要重提",
    };
    if (ready) return {
      tool: "h3_preview_run", args: { projectId, nodeId: ready.nodeId, segmentId: ready.segmentId, runFromCurrent: false },
      why: "从这个 Clip 开始预检，核对预检返回的实际范围（潜空间续写可能纳入连续组）；只提交已获准的范围，并使用对应 planHash 与稳定幂等键",
    };
    const unresolved = failed.find(clip => clip.failure?.code === "ENGINE_VIDEO_STATUS_UNVERIFIED" && clip.taskId && !missing.has(clip.taskId));
    if (unresolved) return { tool: "canvas_task_status", args: { taskId: unresolved.taskId }, why: "查看该原任务的自动回执核对状态，不重新提交生成" };
    const needsReview = clips.find(clip => clip.outputState === "unverified" && !missing.has(clip.taskId));
    if (needsReview) return { tool: "h3_get_clip", args: { projectId, nodeId: needsReview.nodeId, segmentId: needsReview.segmentId, include: ["result"] },
      why: "已选视频有归档，但与当前输入的对应关系待核对；先查回执，不要把待核对等同于必须重生成" };
    if (unavailable) return { tool: "canvas_task_status", args: { taskId: unavailable.taskId }, why: "批量任务状态暂不可读；按原 taskId 确认，不要重提" };
    if (pending.length) return readClip(pending[0], "段有任务状态但无任务号；回读原段查任务，不要重提");
    if (failedRead) return { tool: "canvas_task_status", args: { taskId: failedRead.taskId }, why: "该段失败，先查原任务错误" };
    if (noPrompt.length) return readClip(noPrompt[0], "该段缺提示词，先读保存字段");
    if (noReference.length) return {
      tool: "h3_get_clip_references", args: { projectId, nodeId: noReference[0].nodeId, segmentId: noReference[0].segmentId },
      why: noReference[0].referenceError || "该段缺参考绑定，请先核对现有参考",
    };
    if (stage === "identity" || stage === "scene") return {
      tool: "canvas_get_state", args: { projectId, nodeIds: [...missingIdentity, ...missingScene].slice(0, 100), projection: "media" },
      why: "人物/场景锚点缺媒体，先确认要用的那张图",
    };
    if (stage === "clip-plan") return h3Nodes.length
      ? { tool: "h3_get_node", args: { projectId, nodeId: String(h3Nodes[0].id || "") }, why: "分镜还没成型，先看节点现有 Clip 规划" }
      : { tool: "canvas_create_node", args: { projectId, nodeType: "minimax-h3:video" }, why: "画布缺少 H3 视频节点" };
    const orphan = failed.find(clip => !clip.taskId);
    return orphan ? readClip(orphan, "该段标记失败但没有任务号，先读该段当前状态") : null;
  };
  const nextAction = decide();

  const humanReview = [
    ...characterNodes.map((node) => ({ nodeId: String(node.id || ""), storageKey: activeMediaKeyOf(node), reason: "角色身份锚点，必须目视" })),
    ...sceneNodes.map((node) => ({ nodeId: String(node.id || ""), storageKey: activeMediaKeyOf(node), reason: "场景母图，必须目视" })),
    // 出片后最该人眼确认的是成片本身：给一条抽帧锚点，避免「都绿了但没人看过」。
    ...(stage === "deliver" ? clips.map((clip) => ({ nodeId: clip.nodeId, storageKey: clip.firstResultKey, reason: "成片抽帧核对" })) : []),
  ].filter((item) => Boolean(item.storageKey));
  const section = String(input.section || (input.cursor !== undefined || input.offset !== undefined || input.pageSize !== undefined ? "blockers" : ""));
  const blockerCountsByCode: Record<string, number> = Object.create(null);
  for (const blocker of blockers) {
    const code = String(blocker.code);
    blockerCountsByCode[code] = (blockerCountsByCode[code] || 0) + 1;
  }
  const pages: Record<string, { total: number; returnedCount: number; offset: number; pageSize: number; truncated: boolean; nextOffset?: number; nextRead?: Record<string, unknown> }> = {};
  function page<T>(name: string, items: T[], defaultSize: number, defaultVisible = true) {
    const selected = section === name;
    if (section && !selected) return [];
    const size = selected ? Number(input.pageSize ?? defaultSize) : defaultSize;
    const showing = selected || defaultVisible;
    let offset = selected ? Number(input.offset ?? 0) : 0;
    const cursor = selected ? input.cursor : undefined;
    const stamp = () => crypto.createHash("sha256").update(JSON.stringify([projectId, revision, onlyNodeId, name, size, items])).digest("hex");
    let fingerprint: string | undefined;
    if (cursor !== undefined) {
      const parts = /^(0|[1-9]\d*):([a-f0-9]{64})$/.exec(String(cursor));
      if (input.offset !== undefined || !parts || !Number.isSafeInteger(Number(parts[1])) || Number(parts[1]) > items.length || parts[2] !== (fingerprint = stamp()))
        throw Object.assign(new Error("INVALID_CURSOR: 诊断范围或内容已变化，请从该集合首页重读；cursor 不与 offset 混用"), { code: "INVALID_CURSOR" });
      offset = Number(parts[1]);
    }
    const rows = showing ? items.slice(offset, offset + size) : [];
    const next = offset + rows.length;
    const truncated = next < items.length;
    pages[name] = { total: items.length, returnedCount: rows.length, offset, pageSize: size, truncated,
      ...(truncated ? { nextOffset: next, nextRead: { tool: "canvas_next", args: { projectId, ...(onlyNodeId ? { nodeId: onlyNodeId } : {}),
        section: name, pageSize: size, cursor: next + ":" + (fingerprint ?? stamp()) } } } : {}) };
    return rows;
  }
  const blockerPage = page("blockers", blockers, 12);
  const clipPage = page("clips", clips, 50, view === "full");
  const warningPage = page("warnings", unusedMissingMedia, 12);
  const reviewPage = page("humanReview", humanReview, 4);
  const unavailablePage = page("unavailableTasks", missingTaskIds, 32);


  return {
    ok: true,
    projectId,
    revision,
    stage,
    settled: {
      identity: characterNodes.length ? missingIdentity.length === 0 : null,
      scene: sceneNodes.length ? missingScene.length === 0 : null,
      clipRefs: clips.length ? noReference.length === 0 : null,
      clipPlan: clips.length ? noPrompt.length === 0 : false,
      clipRun: clips.length ? clips.every((clip) => clip.hasResult) : false,
    },
    counts: {
      h3Nodes: h3Nodes.length, clips: clips.length, running: running.length, failed: failed.length,
      awaitingConfirmation: waitingConfirmation.length, missingPrompt: noPrompt.length,
      missingReference: noReference.length, done: clips.filter((clip) => clip.hasResult).length,
    },
    ...(!section || section === "blockers" ? { blockers: blockerPage } : {}),
    blockerCount: blockers.length, blockerCountsByCode, pages,
    ...(section === "unavailableTasks" ? { unavailableTasks: unavailablePage } : {}),
    ...((!section && unusedMissingMedia.length) || section === "warnings" ? { warnings: [{ code: "UNUSED_NODE_MEDIA_MISSING", nodeIds: warningPage, count: unusedMissingMedia.length }] } : {}),
    nextAction,
    ...(!section || section === "humanReview" ? { humanReview: reviewPage } : {}),
    budget: { reads: 1 + Number(taskIds.length > 0), writes: 0, limit: { reads: 3 } },
    ...((!section && view === "full") || section === "clips" ? {
      clips: clipPage.map((clip) => ({
        nodeId: clip.nodeId, segmentId: clip.segmentId, ...(clip.title ? { title: clip.title } : {}),
        status: clip.status, ...(clip.taskStatus ? { taskStatus: clip.taskStatus } : {}),
        promptChars: clip.promptChars, referenceCount: clip.referenceCount, characterGroups: clip.characterGroups,
        hasResult: clip.hasResult, ...(clip.outputState ? { outputState: clip.outputState } : {}), ...(clip.outdated ? { outdated: true } : {}),
        ...(clip.failure ? { failure: clip.failure } : {}),
      })),
      ...(pages.clips.truncated ? { clipsTruncated: true } : {}),
    } : {}),
  };
}

async function fetchCanvasProjects(
  config: ReturnType<typeof loadConfig>,
  filter?: { episodeId?: string },
  options: { summary?: boolean } = {},
): Promise<CanvasProject[]> {
  const params = new URLSearchParams();
  if (filter?.episodeId) params.set("episodeId", filter.episodeId);
  if (options.summary) params.set("summary", "true");
  params.set("token", config.token);
  const url = `${config.url.replace(/\/$/, "")}/canvas/projects?${params.toString()}`;
  const response = await fetch(url);
  const body = (await response.json().catch(() => ({}))) as {
    projects?: CanvasProject[];
    error?: string;
  };
  if (!response.ok || !Array.isArray(body.projects))
    throw new Error(body.error || `读取画布失败: HTTP ${response.status}`);
  return body.projects;
}

async function fetchCurrentCanvasProject(
  config: ReturnType<typeof loadConfig>,
  projectId: string,
): Promise<CanvasProject> {
  const id = projectId || await onlyCanvasProjectId(config);
  return fetchCanvasProjectById(config, id);
}

async function onlyCanvasProjectId(config: ReturnType<typeof loadConfig>): Promise<string> {
  const projects = await fetchCanvasProjects(config, undefined, { summary: true });
  if (projects.length !== 1) throw new Error("请显式指定 projectId 或先设置唯一活动画布");
  return projects[0].id;
}

async function fetchCanvasProjectById(config: ReturnType<typeof loadConfig>, id: string, query = "") {
  const url = `${config.url.replace(/\/$/, "")}/canvas/projects/${encodeURIComponent(id)}?token=${encodeURIComponent(config.token)}${query}`;
  const response = await fetch(url);
  const body = (await response.json().catch(() => ({}))) as { project?: CanvasProject; error?: string };
  if (response.status === 404) throw new Error(`画布不存在: ${id}`);
  if (!response.ok || !body.project) throw new Error(body.error || `读取画布失败: HTTP ${response.status}`);
  return body.project;
}

async function fetchCanvasProjectIndex(config: ReturnType<typeof loadConfig>, projectId: string, ifRevision?: number) {
  const id = projectId || await onlyCanvasProjectId(config);
  return fetchCanvasProjectById(config, id, `&view=index${ifRevision === undefined ? "" : `&ifRevision=${ifRevision}`}`);
}

async function fetchCanvasProjectNodes(config: ReturnType<typeof loadConfig>, projectId: string, nodeIds: string[], input: Record<string, unknown> = {}) {
  const query = new URLSearchParams({ view: "nodes", nodeIds: JSON.stringify(nodeIds) });
  if (input.projection !== undefined) query.set("projection", String(input.projection));
  if (input.includeConnections !== undefined) query.set("includeConnections", String(input.includeConnections));
  return fetchCanvasProjectById(config, projectId, `&${query}`);
}

async function fetchCanvasProjectSelection(config: ReturnType<typeof loadConfig>, projectId: string, mode: "nodes" | "summary") {
  // Both tools return only nodes. Keep full node fields for the selection tool,
  // including its exact 240-character title contract, but never fetch edges.
  return fetchCanvasProjectById(config, projectId, `&view=selection&includeConnections=false${mode === "summary" ? "&projection=summary" : ""}`);
}

/**
 * 用本次写操作已经读取到的最新项目快照做轻量预检。
 * 不再额外调用完整 canvas_get_state，也不阻断幂等删除竞态。
 */
function preflightExistingCanvasState(
  name: ToolName,
  input: Record<string, unknown>,
  project: Record<string, unknown>,
) {
  if (!EXISTING_CANVAS_STATE_TOOLS.has(name)) return;

  const existingNodeIds = new Set(nodesOf(project).map((node) => String(node.id || "")).filter(Boolean));
  const missingNodeIds = new Set<string>();
  const requireNode = (value: unknown) => {
    const id = String(value || "").trim();
    if (id && !existingNodeIds.has(id)) missingNodeIds.add(id);
  };

  const referenceNodeIds = Array.isArray(input.referenceNodeIds)
    ? input.referenceNodeIds
    : [];
  switch (name) {
    case "canvas_apply_ops": {
      const knownNodeIds = new Set(existingNodeIds);
      const ops = Array.isArray(input.ops) ? input.ops : [];
      for (const item of ops) {
        const op = recordOf(item);
        const type = String(op.type || "");
        if (type === "add_node") {
          const id = String(op.id || "").trim();
          if (id) knownNodeIds.add(id);
          continue;
        }
        if (type === "update_node" || type === "run_generation") {
          const id = String(op.id || op.nodeId || "").trim();
          if (id && !knownNodeIds.has(id)) missingNodeIds.add(id);
          const refs = Array.isArray(op.referenceNodeIds) ? op.referenceNodeIds : [];
          for (const ref of refs) {
            const refId = String(ref || "").trim();
            if (refId && !knownNodeIds.has(refId)) missingNodeIds.add(refId);
          }
          continue;
        }
        if (type === "update_h3_segment" || type === "add_h3_segment" || type === "replace_h3_segments") {
          const id = String(op.nodeId || "").trim();
          if (id && !knownNodeIds.has(id)) missingNodeIds.add(id);
          continue;
        }
        if (type === "connect_nodes") {
          const fromNodeId = String(op.fromNodeId || "").trim();
          const toNodeId = String(op.toNodeId || "").trim();
          if (fromNodeId && !knownNodeIds.has(fromNodeId)) missingNodeIds.add(fromNodeId);
          if (toNodeId && !knownNodeIds.has(toNodeId)) missingNodeIds.add(toNodeId);
          continue;
        }
        if (type === "select_nodes") {
          for (const id of Array.isArray(op.ids) ? op.ids : []) {
            const nodeId = String(id || "").trim();
            if (nodeId && !knownNodeIds.has(nodeId)) missingNodeIds.add(nodeId);
          }
          continue;
        }
        // delete_node/delete_connections are intentionally not preflighted:
        // the collaboration protocol defines missing delete targets as idempotent no-ops.
        if (type === "delete_node") {
          const ids = [
            ...(op.id ? [String(op.id)] : []),
            ...(Array.isArray(op.ids) ? op.ids.map(String) : []),
          ];
          for (const id of ids) knownNodeIds.delete(id);
        }
      }
      break;
    }
    case "canvas_update_node":
    case "canvas_resize_node":
      requireNode(input.id);
      break;
    case "canvas_move_nodes":
      for (const item of Array.isArray(input.items) ? input.items : []) requireNode(recordOf(item).id);
      break;
    case "canvas_connect_nodes":
      for (const item of Array.isArray(input.connections) ? input.connections : []) {
        const connection = recordOf(item);
        requireNode(connection.fromNodeId);
        requireNode(connection.toNodeId);
      }
      break;
    case "canvas_select_nodes":
      for (const id of Array.isArray(input.ids) ? input.ids : []) requireNode(id);
      break;
    case "canvas_run_generation":
      requireNode(input.nodeId);
      for (const id of referenceNodeIds) requireNode(id);
      break;
    case "canvas_set_generation_references":
      requireNode(input.nodeId);
      for (const id of referenceNodeIds) requireNode(id);
      break;
    case "canvas_create_generation_flow":
    case "canvas_generate_text":
    case "canvas_generate_image":
    case "canvas_generate_video":
    case "canvas_generate_audio":
      for (const id of referenceNodeIds) requireNode(id);
      break;
  }

  if (!missingNodeIds.size) return;
  const nodes = nodesOf(project);
  const summaries = nodes.slice(0, 100).map(nodeSummary);
  const preflight = {
    project: projectSummary(project as CanvasProject),
    missingNodeIds: [...missingNodeIds],
    nodes: summaries,
    referenceCandidates: summaries.filter((node) => node.type !== "config"),
    truncated: nodes.length > summaries.length,
  };
  const firstMissingNodeId = [...missingNodeIds][0];
  throw Object.assign(
    new Error(`当前画布状态已变化，找不到节点：${firstMissingNodeId}；请先调用 canvas_inspect 后重新组织操作`),
    {
      code: "NODE_NOT_FOUND",
      projectId: String(project.id || ""),
      nodeId: firstMissingNodeId,
      preflight,
    },
  );
}

function buildCanvasImageInputManifest(project: CanvasProject, input: Record<string, unknown>) {
  const nodeId = String(input.nodeId || "");
  const nodes = nodesOf(project as Record<string, unknown>);
  const nodeById = new Map<string, Record<string, unknown>>();
  for (const node of nodes) {
    const id = String(node.id || "");
    if (!nodeById.has(id)) nodeById.set(id, node);
  }
  const target = nodeById.get(nodeId);
  if (!target) throw new Error(`找不到图片生成节点:${nodeId}`);
  const mode = String(input.mode || recordOf(target.metadata).generationMode || (target.type === "image" ? "image" : ""));
  if (mode !== "image") throw new Error(`节点 ${nodeId} 不是图片生成节点`);
  const requested = Array.isArray(input.referenceNodeIds) ? [...new Set(input.referenceNodeIds.map(String))] : [];
  const sourceIds = requested.length ? requested : connectionsOf(project as Record<string, unknown>)
    .filter((edge) => String(edge.toNodeId || "") === nodeId)
    .sort((a, b) => Number(a.order ?? Number.MAX_SAFE_INTEGER) - Number(b.order ?? Number.MAX_SAFE_INTEGER))
    .map((edge) => String(edge.fromNodeId || ""))
    .filter((id) => nodeById.get(id)?.type !== "text");
  const sourceIdSet = new Set(sourceIds);
  const metadata = recordOf(target.metadata);
  const selections = { ...recordOf(metadata.characterReferences) };
  const supplied = recordOf(input.characterImageKeys);
  for (const [id, imageKeys] of Object.entries(supplied))
    selections[id] = { ...recordOf(selections[id]), imageKeys };
  const issues: string[] = [];
  for (const id of Object.keys(supplied)) if (!sourceIdSet.has(id)) issues.push(`characterImageKeys 包含未连接的角色节点:${id}`);
  for (const id of sourceIds) {
    const source = nodeById.get(id);
    if (!source) { issues.push(`参考节点不存在:${id}`); continue; }
    if (source.type !== "character") continue;
    const images = Array.isArray(recordOf(source.metadata).characterImages) ? recordOf(source.metadata).characterImages as Array<Record<string, unknown>> : [];
    const keys = images.map((image) => String(image.storageKey || "")).filter(Boolean);
    const selected = recordOf(selections[id]).imageKeys;
    const selectedKeys = Array.isArray(selected) ? selected.map(String) : [];
    if (keys.length > 1 && !selectedKeys.length) issues.push(`角色 ${id} 有多张图，需明确 characterImageKeys`);
    if (selectedKeys.some((key) => !keys.includes(key))) issues.push(`角色 ${id} 的所选图片不在角色节点中`);
  }
  const preview = { ...project, nodes: nodes.map((node) => String(node.id || "") === nodeId
    ? { ...node, metadata: { ...metadata, characterReferences: selections } }
    : node) } as CanvasProject;
  const references = requested.length
    ? resolveCanvasImageReferencesByIds(preview, nodeId, requested)
    : resolveCanvasImageReferences(preview, nodeId) || [];
  const manifest = references.map((ref, index) => ({ ordinal: index + 1, id: ref.id, name: ref.name, storageKey: ref.storageKey || "", mimeType: ref.mimeType }));
  const manifestHash = crypto.createHash("sha256").update(JSON.stringify([nodeId, sourceIds, manifest])).digest("hex");
  return { ok: issues.length === 0, projectId: project.id, nodeId, revision: project.revision, referenceNodeIds: sourceIds, references: manifest, issues, manifestHash };
}

function nodesOf(project: Record<string, unknown>) {
  return Array.isArray(project.nodes)
    ? (project.nodes as Array<Record<string, unknown>>)
    : [];
}
function connectionsOf(project: Record<string, unknown>) {
  return Array.isArray(project.connections)
    ? (project.connections as Array<Record<string, unknown>>)
    : [];
}
/** 单一的目录/图关系投影与分页契约由 canvas-agent 共享包提供。 */
function compactProjectSummary(project: Record<string, unknown>, input: Record<string, unknown>) {
  try {
    return summarizeCanvasState(project, input, MAX_TOOL_OUTPUT_BYTES);
  } catch (error) {
    if (error instanceof CanvasStateOverflowError) throw new McpPayloadOverflowError(error.bytes, error.chars, MAX_TOOL_OUTPUT_BYTES, "canvas_get_state");
    throw error;
  }
}

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function continuityCheckReceipt(value: unknown, input: Record<string, unknown>) {
  const envelope = recordOf(value);
  const check = recordOf(envelope.check || value);
  const diagnostics = Array.isArray(check.diagnostics) ? check.diagnostics : [];
  const selectedTargets = Array.isArray(check.selectedTargets) ? check.selectedTargets : Array.isArray(input.targetIds) ? input.targetIds : [];
  const kind = String(input.kind || "episode"), id = String(input.id || "");
  return {
    ok: envelope.ok !== false,
    operationId: String(check.operationId || input.operationId || ""),
    replayed: check.replayed === true,
    status: String(check.verdict || check.status || "unknown"),
    snapshot: String(check.snapshot || input.snapshot || "draft"),
    revision: typeof check.revision === "number" ? check.revision : undefined,
    sourceHash: typeof check.sourceHash === "string" ? check.sourceHash : undefined,
    selectedTargetCount: selectedTargets.length,
    diagnosticCounts: {
      total: diagnostics.length,
      blocking: diagnostics.filter((item: unknown) => recordOf(item).severity !== "warning").length,
      warnings: diagnostics.filter((item: unknown) => recordOf(item).severity === "warning").length,
    },
    nextRead: { tool: "production_get_continuity", input: { kind, id, snapshot: String(check.snapshot || input.snapshot || "draft"), view: "issues", pageSize: 20 } },
  };
}

function continuityReadProjection(value: unknown, input: Record<string, unknown>) {
  const envelope = recordOf(value), continuity = recordOf(envelope.continuity || value), report = recordOf(continuity.report);
  const selectedTargets = Array.isArray(report.selectedTargets) ? report.selectedTargets : [];
  const nextInput: Record<string, unknown> = { ...input, pageSize: Number(input.pageSize || 20) };
  if (continuity.nextCursor) nextInput.cursor = continuity.nextCursor;
  const projected = { ...continuity };
  delete projected.report;
  return {
    ...envelope,
    continuity: {
      ...projected,
      ...(Object.keys(report).length ? { reportSummary: {
        operationId: report.operationId,
        verdict: report.verdict,
        checkedAt: report.checkedAt,
        sourceHash: report.sourceHash,
        runtimeId: report.runtimeId,
        selectedTargetCount: selectedTargets.length,
        diagnosticCount: Array.isArray(report.diagnostics) ? report.diagnostics.length : 0,
        stale: report.stale === true,
      } } : {}),
      nextRead: { tool: "production_get_continuity", input: nextInput },
    },
  };
}

class McpPayloadOverflowError extends Error {
  readonly code = "OUTPUT_TOO_LARGE";
  readonly bytes: number;
  readonly chars: number;
  readonly limitBytes: number;
  readonly tool: string;
  constructor(bytes: number, chars: number, limitBytes: number, tool: string) {
    super(
      `工具 ${tool} 的返回体为 ${bytes} 字节（${chars} 字符），超过单次输出上限 ${limitBytes} 字节。${tool === "h3_list_models" ? "使用 view: entries、categories、query 和显式 pageSize 分页读取。" : tool === "director_subagent" ? "使用 action:get、view:summary 获取状态；完整结果通过 view:result、chunkBytes/cursor 分块读取。" : tool === "production_get" ? "checkout 超限使用原筛选与 chunkBytes/cursor 分块或缩小 targetIds；摘要使用 production_get；指定章节使用 production_get_source(sourceSection, pageSize/cursor)，产物目录使用 production_get_artifact_index 分页，单个提示词使用 production_get_artifact(targetId, chunkBytes/cursor)。不要请求完整制作稿。" : tool === "production_get_version" ? "摘要使用 production_get_version；历史章节使用 production_get_version_source，产物目录使用 production_get_version_artifact_index 分页，单个提示词使用 production_get_version_artifact(targetId, chunkBytes/cursor)。不要请求完整历史快照。" : /production|scene_version/.test(tool) ? "使用摘要视图；按 sourceSection、targetIds 定向读取，并用 pageSize/cursor 或 chunkBytes 分页和分块。" : tool === "canvas_get_state" ? "使用 nodeIds 定向读取，或 nodeLimit/nodeOffset 分页；H3 正文使用 h3_get_clip 定向工具。" : tool === "drama_get_episode" ? "传 view='summary'，或保持 canvasView='ref' 只读剧情与画布引用；画布节点用 canvas_get_state(nodeIds/nodeLimit/nodeOffset) 分页，协作文本用 canvas_read_text。" : "请使用该工具 schema 支持的定向读取参数缩小范围。"}`,
    );
    this.name = "McpPayloadOverflowError";
    this.bytes = bytes;
    this.chars = chars;
    this.limitBytes = limitBytes;
    this.tool = tool;
  }
}

/** 测量返回体的 UTF-8 字节数与字符数（字节口径与线上传输一致）。无法序列化时返回 0（不拦截）。 */
function measureToolResultSize(result: unknown): { bytes: number; chars: number } {
  try {
    const text = JSON.stringify(result);
    return typeof text === "string"
      ? { bytes: Buffer.byteLength(text, "utf8"), chars: text.length }
      : { bytes: 0, chars: 0 };
  } catch {
    return { bytes: 0, chars: 0 };
  }
}

/** 成功返回体超过上限即抛错；调用方位于 try 内，会被统一记为 tool.failed/OUTPUT_TOO_LARGE。 */
function enforceToolOutputLimit(tool: string, payload: unknown) {
  if (MAX_TOOL_OUTPUT_BYTES <= 0) return;
  const { bytes, chars } = measureToolResultSize(payload);
  if (bytes > MAX_TOOL_OUTPUT_BYTES) throw new McpPayloadOverflowError(bytes, chars, MAX_TOOL_OUTPUT_BYTES, tool);
}

/** 指纹计算时忽略的字段：它们只描述「这次调用」，不描述「读到的内容」。 */
const FINGERPRINT_OMIT_KEYS = new Set(["traceId", "contentFingerprint", "unchanged", "bytes"]);

/**
 * 读取内容的稳定指纹（P7c）。
 *
 * 用键序无关的规范化 JSON，保证同一投影/字段范围的相同内容得到同一哈希；
 * 与内容无关的调用元信息（traceId 等）先剔除，否则每次调用都会变。
 */
function readContentFingerprint(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const body = Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(([key]) => !FINGERPRINT_OMIT_KEYS.has(key)),
    );
    return crypto.createHash("sha256").update(canonicalProduction(body)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * 重复读取短路（P7c）。
 *
 * 行为：静态读取一律在回执里附带 `contentFingerprint`；调用方下次把该值放进
 * `ifChanged`，内容没变就只回 `{unchanged:true, contentFingerprint, revision, bytes:0}`，
 * 不再重复返回正文。
 *
 * 不做的事：不缓存正文（只比较哈希）、不自动短路（必须显式传 `ifChanged`）、
 * 不作用于任务状态/结果这类动态查询 —— 旧结果比多读一次更危险。
 */
function applyReadShortCircuit(tool: string, input: Record<string, unknown>, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, shortCircuited: false };
  if (!isStaticRead(tool, input)) return { value, shortCircuited: false };
  const fingerprint = readContentFingerprint(value);
  if (!fingerprint) return { value, shortCircuited: false };
  const requested = typeof input.ifChanged === "string" ? input.ifChanged.trim().toLowerCase() : "";
  if (/^[a-f0-9]{64}$/.test(requested) && requested === fingerprint) {
    const revision = (value as Record<string, unknown>).revision;
    return {
      value: {
        unchanged: true,
        contentFingerprint: fingerprint,
        tool,
        ...(typeof revision === "number" ? { revision } : {}),
        bytes: 0,
      },
      shortCircuited: true,
    };
  }
  return { value: { ...(value as Record<string, unknown>), contentFingerprint: fingerprint }, shortCircuited: false };
}

/** 把改写后的值塞回工具原始返回体（插件工具返回 MCP content 数组，不能只换 value）。 */
function withReplacedToolValue(result: unknown, value: unknown) {
  const source = recordOf(result);
  if (!Array.isArray(source.content)) return result;
  return { ...source, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** 超限时把「实际多大 / 上限多少」写进 outputSummary，让诊断能显示超了多少。
 *  注意 outputChars 与既有指标口径一致（字符数），字节数另开 outputBytes 字段。 */
function payloadOverflowSummary(error: unknown) {
  if (!(error instanceof McpPayloadOverflowError)) return {};
  return {
    outputBytes: error.bytes,
    outputBytesLimit: error.limitBytes,
    outputChars: error.chars,
  };
}

function toolErrorResult(
  error: unknown,
  tool: ToolName,
  input: Record<string, unknown>,
  state: McpSessionState,
  traceId?: string,
  classified = classifyToolError(error, input, state, tool),
) {
  const { message, code, suggestedAction } = classified;
  const value = {
    ok: false,
    traceId,
    error: {
      code, message, recoverable: classified.recoverable,
      scope: classified.scope,
      doNotRetry: classified.doNotRetry,
      ...(classified.fix ? { fix: classified.fix } : {}),
      ...(classified.retryPolicy ? { retryPolicy: classified.retryPolicy } : {}),
      ...(classified.handlerInvoked !== undefined ? { handlerInvoked: classified.handlerInvoked } : {}),
      ...(classified.issues.length ? { issues: classified.issues } : {}),
      ...structuredErrorMetadata(error),
    },
    currentState: {
      tool,
      activeProjectId: state.activeProjectId,
      requestedProjectId: input.projectId || null,
      requestedTaskId: input.taskId || null,
    },
    errorContext: mcpToolErrorContext(error, input, state, tool).outputSummary,
    suggestedAction,
  };
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}

function backendErrorInfo(error: unknown) {
  const value = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  const status = typeof value.status === "number" ? value.status : undefined;
  const kind = typeof value.kind === "string" ? value.kind : undefined;
  const code = typeof value.code === "string" ? value.code : undefined;
  const taskId = typeof value.taskId === "string" ? value.taskId : undefined;
  return { status, kind, code, taskId };
}

function structuredErrorMetadata(error: unknown) {
  const value = recordOf(error);
  const result: Record<string, unknown> = {};
  for (const key of ["expectedRevision", "actualRevision", "revision", "committed", "snapshotAvailable"] as const) {
    const item = value[key];
    if (typeof item === "number" || typeof item === "boolean") result[key] = item;
  }
  if (Array.isArray(value.conflictTargets)) result.conflictTargets = value.conflictTargets.map(String);
  if (typeof value.taskId === "string") result.taskId = value.taskId;
  // 领域错误自带的结构化上下文（启用开关、可用场次目录、范围缺口）原样保留，
  // 让调用方一次就能纠正，不必靠试错。
  if (value.details && typeof value.details === "object" && !Array.isArray(value.details)) result.details = value.details;
  return result;
}

/** 场次不存在时给出可用的场次实例 id，替代“检查 errorContext”这类空泛提示。 */
function sceneNotFoundSuggestion(error: unknown) {
  const details = recordOf(recordOf(error).details);
  const available = Array.isArray(details.availableScenes) ? details.availableScenes.map(recordOf).map(item => String(item.sceneId || "")).filter(Boolean) : [];
  const detectedKind = typeof details.detectedKind === "string" ? details.detectedKind : "";
  const misuse = detectedKind === "segment" ? "传的是 Segment（Clip）ID，不是场次实例 ID。"
    : detectedKind === "environment" ? "传的是环境（scene_registry）ID，不是场次实例 ID。"
    : "";
  return {
    action: `${misuse}${available.length
      ? `改用 details.availableScenes 中的场次实例 id（${available.slice(0, 8).join("、")}${available.length > 8 ? " 等" : ""}）重提；不需要重读整份源稿。`
      : "当前制作稿没有场次目录；先同步场次或建立正式剧本段落后再启动。"}`,
    ...(available.length ? { retryInput: { sceneIds: available.slice(0, 8) } } : {}),
  };
}

function inputTaskIds(input: Record<string, unknown>) {
  const ids = Array.isArray(input.taskIds) ? input.taskIds.map(String).filter(Boolean) : [];
  const taskId = typeof input.taskId === "string" ? input.taskId : "";
  return [...new Set(taskId ? [taskId, ...ids] : ids)];
}

function h3ConfirmationSuggestion(task: Record<string, unknown>) {
  const pending = recordOf(task.confirmation).pending;
  const item = Array.isArray(pending) ? recordOf(pending[0]) : {};
  return {
    tool: "canvas_h3_confirmation",
    input: { taskId: String(task.taskId || ""), segmentId: String(item.segmentId || ""), expectedRevision: Number(recordOf(task.confirmation).revision || 0) },
    actionChoices: ["confirm", "keep_first_pass", "discard"],
    note: "请先查看一采结果，由用户明确选择 action；此处不会自动确认二采。",
  };
}

function waitTasksAction(taskIds: string[]) {
  const groups = chunkTaskIds(taskIds);
  return {
    tool: "canvas_wait_tasks",
    input: { taskIds: groups[0] || [] },
    ...(groups.length > 1
      ? {
          additionalActions: groups.slice(1).map((group) => ({
            tool: "canvas_wait_tasks",
            input: { taskIds: group },
          })),
        }
      : {}),
  };
}

function chunkTaskIds(taskIds: string[]) {
  const groups: string[][] = [];
  for (let index = 0; index < taskIds.length; index += 32)
    groups.push(taskIds.slice(index, index + 32));
  return groups;
}

function safeErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/([?&](?:token|api[_-]?key|authorization|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 240);
}

function errorTaskIds(error: unknown) {
  const value = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  const taskIds = Array.isArray(value.taskIds) ? value.taskIds.map(String).filter(Boolean) : [];
  if (typeof value.taskId === "string" && value.taskId) taskIds.unshift(value.taskId);
  return [...new Set(taskIds)];
}

function errorOperationId(error: unknown, input: Record<string, unknown>) {
  const value = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  return optionalText(value.operationId || input.operationId);
}

function mcpInputProjectId(input: Record<string, unknown>, state: McpSessionState) {
  if (input.projectId) return input.projectId;
  if (input.kind === "canvas") return input.id;
  if (input.kind === "episode" || input.kind === "scene") return undefined;
  return state.activeProjectId;
}
function mcpInputNodeId(input: Record<string, unknown>) {
  return input.nodeId || (["episode", "canvas", "scene"].includes(String(input.kind)) ? undefined : input.id);
}

function mcpToolErrorContext(
  error: unknown,
  input: Record<string, unknown>,
  state: McpSessionState,
  tool = "",
): Partial<McpObservabilityEventInput> {
  const backendError = backendErrorInfo(error);
  const taskIds = errorTaskIds(error);
  const operationId = errorOperationId(error, input);
  const value = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  const preflight = recordOf(value.preflight);
  const revision = ["revision", "expectedRevision", "actualRevision"]
    .map((key) => [key, value[key] as unknown] as const)
    .filter(([, item]) => typeof item === "number")
    .reduce<Record<string, number>>((result, [key, item]) => {
      result[key] = item as number;
      return result;
    }, {});
  return {
    projectId: optionalText(value.projectId || mcpInputProjectId(input, state)),
    nodeId: optionalText(value.nodeId || mcpInputNodeId(input)),
    operationId,
    taskId: optionalText(taskIds[0] || input.taskId),
    outputSummary: {
      errorCode: backendError.code,
      errorKind: backendError.kind,
      httpStatus: backendError.status,
      message: safeErrorMessage(error),
      createdTaskIds: new Set(["canvas_generate_video_batch", "canvas_generate_text", "canvas_generate_image", "canvas_generate_video", "canvas_generate_audio", "canvas_generate_image_batch", "canvas_run_generation"]).has(tool) ? taskIds : [],
      waitsForTasks: input.waitForCompletion === true || Array.isArray(input.taskIds),
      ...(Object.keys(preflight).length ? { preflight } : {}),
      ...(revision ? { ...revision } : {}),
    },
  };
}

function classifyToolError(
  error: unknown,
  input: Record<string, unknown>,
  state: McpSessionState,
  toolName = "",
) {
  const backendError = backendErrorInfo(error);
  const message =
    error instanceof z.ZodError
      ? error.issues
          .map(
            (issue) =>
              `${issue.path.join(".") || "input"}: ${issue.message}`,
          )
          .join("; ")
      : error instanceof Error
        ? error.message
        : String(error);
  const selectionRequired =
    backendError.code === "PROJECT_SELECTION_REQUIRED" ||
    /显式指定 projectId|活动画布|缺少 projectId/.test(message);
  const missingProject =
    backendError.code === "PROJECT_NOT_FOUND" || /画布不存在|project not found/i.test(message);
  const missingTask =
    backendError.code === "TASK_NOT_FOUND" ||
    (backendError.status === 404 && /task|任务/i.test(message)) ||
    /生成任务不存在|任务不存在|task not found/i.test(message);
  const assetMissing = backendError.code === "ASSET_NOT_FOUND" || /素材不存在|asset not found/i.test(message);
  const taskNotCancellable = /任务状态\s*[^，。;；]*不可取消|task (?:is )?not cancellable|cannot cancel (?:a )?(?:completed|failed|cancelled) task/i.test(message);
  const productionRunNotFound = /找不到生产运行|production run .*not found/i.test(message);
  const productionRunEnded = /生产运行已结束|production run (?:has )?already ended/i.test(message);
  const productionRunNotResumable = /生产运行不能继续|production run cannot be resumed/i.test(message);
  const missingNode =
    backendError.code === "NODE_NOT_FOUND" ||
    /(?:节点|node|生成目标).*(?:不存在|not found)|找不到(?:画布)?节点/i.test(
      message,
    );
  const missingSegment =
    backendError.code === "SEGMENT_NOT_FOUND" || /找不到片段|片段不存在|clip not found/i.test(message);
  // 短剧/分集维度的资源不存在。此前这类文案（如 “分集不存在”）不匹配任何分支，
  // 会一路落到 CANVAS_TOOL_FAILED，把“查了不存在的 ID”伪装成通用工具故障。
  const missingEpisode =
    backendError.code === "EPISODE_NOT_FOUND" || /分集不存在|episode not found/i.test(message);
  const missingScene = backendError.code === "SCENE_NOT_FOUND" || /(?:正式)?场次不存在|scene not found/i.test(message);
  const h3ClipOccupied = backendError.code === "H3_CLIP_OCCUPIED";
  const staleH3Preview = backendError.code === "STALE_H3_PREVIEW" || /STALE_H3_PREVIEW|生成预检已过期/.test(message);
  const browserDisconnected = /当前没有已连接网页|no connected (?:webpage|browser)/i.test(message);
  // 分块/定向读取没选到合法产物（“分块读取必须选定一个产物”），是入参约束而非后端崩溃。
  const artifactTargetMissing =
    backendError.code === "ARTIFACT_NOT_FOUND" || /必须选定一个产物|no artifact was selected|must select an artifact/i.test(message);
  const missingModel =
    backendError.code === "MODEL_REQUIRED" ||
    (/模型/.test(message) && /未配置|没有配置|缺少/.test(message));
  const conflict =
    backendError.code === "REVISION_CONFLICT" || /revision|冲突|基线|版本已变化/.test(message);
  // Backend 以 HTTP 4xx 返回的 Zod 校验体（形如 [{"code":"invalid_type","expected":"string","received":"undefined"}]）
  // 不是客户端 z.ZodError，但语义同样是入参缺失/非法，归入 INVALID_INPUT 而不是 CANVAS_TOOL_FAILED。
  const embeddedValidationIssues =
    !(error instanceof z.ZodError) &&
    /"code"\s*:\s*"invalid_/.test(message) &&
    /"(expected|received)"\s*:/.test(message);
  const invalidInput = error instanceof z.ZodError || backendError.code === "INVALID_INPUT" || embeddedValidationIssues;
  const productionDiagnostics = Array.isArray(recordOf(error).diagnostics) ? recordOf(error).diagnostics as Array<Record<string, unknown>> : [];
  // 写操作的失败提示只保留可执行短句：过去是多条「长路径: 长消息」拼成一句，
  // 出口按 240 字符截断后只剩半截路径，调用方无法定位。issues[] 仍保留完整定位。
  const editFailure = productionDiagnostics.find(item => item.code === "INVALID_OPERATION" && typeof item.message === "string");
  const editFailureMessage = editFailure
    ? `${productionDiagnostics.length > 1 ? `共 ${productionDiagnostics.length} 处问题；` : ""}${String(editFailure.message)}`
    : undefined;
  const productionNextActions = Array.isArray(recordOf(error).nextActions) ? recordOf(error).nextActions as Array<Record<string, unknown>> : [];
  const domainCode = productionDiagnostics.length || ["AMBIGUOUS_SEGMENT_ID", "READ_CURSOR_EXPIRED", "SOURCE_FIELDS_UNSUPPORTED", "REFERENCE_INVALID", "MEDIA_IDENTITY_MISMATCH", "IDEMPOTENCY_CONFLICT", "H3_CLIP_OCCUPIED", "STALE_H3_PREVIEW", "ENGINE_VIDEO_STATUS_UNVERIFIED", "ENGINE_VIDEO_RECEIPT_ARCHIVED", "REVIEW_VERSION_REQUIRED", "REVIEW_CONTENT_NOT_READY", "REVIEW_CONTENT_CHANGED", "REVIEW_OPERATION_CONFLICT", "REVIEW_OWNER_MISMATCH", "EPISODE_DRAMA_MISMATCH", "SCRIPT_REVIEW_STALE", "SCRIPT_REVIEW_RECEIPT_INVALID", "SCRIPT_REVIEW_RESOLVED", "SCRIPT_REVIEW_NOT_FOUND", "SCRIPT_REVIEW_NOT_SAVED", "PIPELINE_RETRY_STALE", "PIPELINE_STOP_STALE", "TASK_BINDING_CHANGED", "TASK_CANCEL_NOT_APPLIED", "TASK_HISTORY_PRUNED", "H3_BATCH_SCOPE_MISMATCH"].includes(backendError.code || "") ? backendError.code : undefined;
  const commandCode = ["OPERATION_ID_REUSED", "MCP_COMMAND_MISMATCH", "MCP_COMMAND_REJECTED", "RECEIPT_UNAVAILABLE", "OPERATION_RECEIPT_UNAVAILABLE", "MCP_CALL_CANCELLED", "ASSET_NOT_FOUND", "EDIT_TARGET_MISMATCH", "SERVICE_UNAVAILABLE"].includes(backendError.code || "") ? backendError.code : undefined;
  const authFailure = backendError.status === 401 || backendError.status === 403;
  const timeout = backendError.kind === "timeout";
  const cancelled = backendError.code === "MCP_CALL_CANCELLED" || backendError.kind === "cancelled" || (error instanceof Error && error.name === "AbortError");
  const networkFailure = backendError.kind === "network";
  const invalidResponse = backendError.kind === "invalid_response";
  const payloadOverflow = error instanceof McpPayloadOverflowError;
  const code = cancelled
    ? "MCP_CALL_CANCELLED"
    : taskNotCancellable
      ? "TASK_NOT_CANCELLABLE"
    : productionRunNotFound
      ? "PRODUCTION_RUN_NOT_FOUND"
    : productionRunEnded
      ? "PRODUCTION_RUN_ALREADY_ENDED"
    : productionRunNotResumable
      ? "PRODUCTION_RUN_NOT_RESUMABLE"
    : staleH3Preview
      ? "STALE_H3_PREVIEW"
    : commandCode
    ? commandCode
    : payloadOverflow
    ? "OUTPUT_TOO_LARGE"
    : domainCode
      ? domainCode
    : selectionRequired
    ? "PROJECT_SELECTION_REQUIRED"
    : missingProject
      ? "PROJECT_NOT_FOUND"
      : missingTask
        ? "TASK_NOT_FOUND"
        : missingNode
          ? "NODE_NOT_FOUND"
          : missingSegment
            ? "SEGMENT_NOT_FOUND"
          : missingModel
            ? "MODEL_REQUIRED"
            : conflict
          ? "REVISION_CONFLICT"
            : invalidInput
                ? "INVALID_INPUT"
                : authFailure
                  ? `BACKEND_HTTP_${backendError.status}`
                  : timeout
                    ? "BACKEND_TIMEOUT"
                    : networkFailure
                      ? "BACKEND_NETWORK_ERROR"
                      : invalidResponse
                        ? "BACKEND_INVALID_RESPONSE"
                        : missingEpisode
                          ? "EPISODE_NOT_FOUND"
          : missingScene
            ? "SCENE_NOT_FOUND"
            : browserDisconnected
              ? "BROWSER_NOT_CONNECTED"
                          : artifactTargetMissing
                            ? "ARTIFACT_NOT_FOUND"
                            : backendError.status && backendError.status >= 500
                              ? `BACKEND_HTTP_${backendError.status}`
                              : "CANVAS_TOOL_FAILED";
  const taskIds = inputTaskIds(input);
  const projectId = String(mcpInputProjectId(input, state) || "");
  const compactOperation = state.schemaMode === "compact" && toolName === "production_edit" && error instanceof z.ZodError
    ? error.issues.map(issue => compactEditOperationForIssue(input, issue.path)).find(Boolean) : undefined;
  const suggestedAction = compactOperation
    ? { tool: "production_get_contract", input: { operationType: compactOperation, ...(compactOperation === "patch_director_source" ? { includePatchFields: true } : {}) }, action: "本次未提交，只有 issues 里列出的这几处字段不合格；按 issues 的 path/unexpectedKeys 改完可直接用原 operationId 与同一 expectedRevision 重提，不需要重读合同或整份源稿。" }
    : domainCode === "TASK_HISTORY_PRUNED" ? { action: "历史任务已清理，不能回捞或自动重提。请检查已有媒体。" }
    : domainCode === "TASK_BINDING_CHANGED" ? { action: "重新读取当前 Clip 和原任务身份；不要停止新绑定的任务。" }
    : domainCode?.startsWith("SCRIPT_REVIEW_") ? { tool: "drama_get_script_review", input: { episodeId: input.episodeId, jobId: input.jobId }, action: "重新核对原候选，不自动采纳或重跑改编。" }
    : domainCode?.startsWith("PIPELINE_") ? { tool: "drama_pipeline_status", input: { dramaId: String(input.dramaId || ""), segmentJobs: true }, action: "重新核对当前作业身份及版本，再决定停止或重试。" }
    : domainCode?.startsWith("REVIEW_") ? { tool: "drama_pipeline_status", input: { dramaId: String(input.dramaId || "") }, action: "读取当前审阅状态并重新核对；不得自动批准变化后的内容。" }
    : (commandCode === "OPERATION_RECEIPT_UNAVAILABLE" || domainCode === "IDEMPOTENCY_CONFLICT") && (input.kind === "episode" || input.kind === "canvas") && input.id && input.operationId
    ? { tool: "production_get_operation_receipt", input: { kind: input.kind, id: input.id, operationId: input.operationId }, action: "核对原制作操作回执，不要换新 ID 重发。" }
    : productionNextActions.length ? productionNextActions[0] : commandCode === "OPERATION_ID_REUSED" || commandCode === "MCP_COMMAND_MISMATCH" || commandCode === "RECEIPT_UNAVAILABLE" || commandCode === "OPERATION_RECEIPT_UNAVAILABLE"
    ? { tool: "mcp_get_command_receipt", input: { operationId: String(input.operationId || "") } }
    : cancelled
    ? { action: "本次等待已停止，后台任务不会被取消；可用原 taskId/taskIds 继续查询。" }
    : staleH3Preview
      ? { tool: "h3_preview_run", input: Object.fromEntries(["projectId", "nodeId", "nodeIds", "segmentId", "endSegmentId", "runFromCurrent", "skipCompleted", "forceRegenerate", "params"].filter(key => input[key] !== undefined).map(key => [key, input[key]])), action: "尚未创建生成任务。先用相同范围和参数重新预检，再用新 planHash 与原 idempotencyKey 提交。" }
    : browserDisconnected
      ? { action: "先在当前 Codex 会话连接 Infinite Canvas 网页，再重试此页面工具；Backend 原生 MCP 工具不依赖网页连接。" }
    : assetMissing
      ? { tool: "assets_list", input: { page: 1, pageSize: 20 }, action: "素材 ID 可能已删除或来自旧列表；刷新素材目录后使用其中的精确 ID。" }
    : taskNotCancellable
      ? { tool: toolName.startsWith("h3_") ? "h3_get_task" : "canvas_task_status", input: { taskId: String(input.taskId || "") }, action: "任务已到终态，取消不会改变结果；查询终态即可。" }
    : productionRunNotFound || productionRunEnded || productionRunNotResumable
      ? { tool: "production_get_batch", input: { kind: String(input.kind || "episode"), id: String(input.id || ""), runId: String(input.runId || "") }, action: "先核对原批次状态；已结束或不存在的 runId 不能暂停/继续，也不要创建替代 runId。" }
    : domainCode === "ENGINE_VIDEO_STATUS_UNVERIFIED"
      ? (backendError.taskId
          ? { tool: "canvas_task_status", input: { taskId: backendError.taskId }, action: "查看该原任务的自动回执核对状态，不修改输入或另发生成请求。" }
          : { action: "原视频回执未核实；等待原任务自动核对，不猜任务号或重提生成。" })
    : domainCode === "ENGINE_VIDEO_RECEIPT_ARCHIVED"
      ? { action: "原回执已归档并释放该段；远端是否执行仍未知。只有用户明确要求另生成一次时才新建任务。" }
    : domainCode === "REFERENCE_INVALID"
    ? { tool: "h3_get_clip_references", input: { projectId: String(mcpInputProjectId(input, state) || ""), nodeId: String(input.nodeId || ""), segmentId: String(input.segmentId || "") } }
    : domainCode === "SOURCE_FIELDS_UNSUPPORTED"
      ? { action: "Backend 未确认 fields 投影；更新 Backend 后使用原范围重读，或明确省略 fields 读取原内容，不原样重复此请求。" }
    : domainCode === "MEDIA_IDENTITY_MISMATCH"
      ? { action: "按精确 Clip 和原 taskId 核对归档媒体；不要使用目录最新文件，也不要重提生成" }
    : domainCode === "IDEMPOTENCY_CONFLICT"
      ? (typeof input.idempotencyKey === "string" && input.idempotencyKey
          ? { tool: "canvas_task_status", input: { taskId: input.idempotencyKey } }
          : { action: "原幂等键属于另一份生成输入；先查原任务，不能把它当作本次任务或重复排队" })
    : h3ClipOccupied
      ? (backendError.taskId
          ? { tool: "h3_get_task", input: { taskId: backendError.taskId }, action: "先查询占用该 Clip 的原任务；不要重复提交，待原任务结束后再运行。" }
          : { action: "目标 Clip 正被其他任务占用；先查询原任务，待其结束后再运行。" })
    : payloadOverflow
    ? {
        action: error instanceof McpPayloadOverflowError && error.tool === "production_get_contract"
          ? "传精确 operationType 获取单操作合同；省略不需要的 moduleId 和完整合同附加项。"
          : error instanceof McpPayloadOverflowError && ["production_get", "production_get_version"].includes(error.tool)
          ? "checkout 使用 chunkBytes/cursor 或 targetIds；不要重读完整制作稿；改用摘要工具、指定 sourceSection 的源稿工具、分页产物索引或指定 targetId 的提示词分块工具。"
          : error instanceof McpPayloadOverflowError && error.tool === "canvas_get_state"
          ? "使用 nodeIds 配合 projection:summary/media/generation，或用 nodeLimit/nodeOffset 分页；完整正文使用专用分块读取或 canvas_export_snapshot。"
          : error instanceof McpPayloadOverflowError && error.tool === "h3_get_clip"
          ? "减少 segmentIds，或只读取本次需要的 fields；编译正文用 h3_get_clip_prompt(view:compiled,chunkBytes/cursor)。"
          : "按该工具 schema 使用摘要或定向分页读取；不要原样重复超限请求。",
      }
    : selectionRequired
    ? { tool: "canvas_list_projects", input: {} }
    : missingProject
      ? { tool: "canvas_list_projects", input: {} }
      : code === "AMBIGUOUS_SEGMENT_ID"
        ? { action: "按 error.details 中的候选节点或物理 Clip ID 确认唯一落点，再读取；不要重试原歧义标识。" }
      : missingTask && projectId
        ? { tool: "canvas_task_status", input: { projectId } }
    : code === "SEGMENT_NOT_FOUND"
      ? projectId && input.nodeId
        ? { tool: "h3_get_node", input: { projectId, nodeId: String(input.nodeId) } }
        : projectId
          ? { tool: "production_get_canvas_context", input: { projectId } }
          : { tool: "canvas_list_projects", input: {} }
    : conflict && toolName.startsWith("production_")
      ? input.kind === "scene"
        ? { tool: "production_get_scene_production", input: { sceneId: String(input.id || ""), view: "summary" }, action: "回读当前场次 revision 与目标状态后再准备或提交。" }
        : { tool: "production_get", input: { kind: String(input.kind || "episode"), id: String(input.id || "") }, action: "回读当前制作稿 revision 和目标状态后再准备或提交。" }
    : missingNode || conflict
      ? {
          tool: "canvas_get_state",
          input: {
            projectId: String(mcpInputProjectId(input, state) || "") || undefined,
          },
        }
      : missingEpisode
          ? { tool: "drama_list_episodes", input: {}, action: "先用分集列表核对有效的 episodeId，再用真实存在的 ID 读取制作稿。" }
          : missingScene
            ? sceneNotFoundSuggestion(error)
            : artifactTargetMissing
            ? (input.kind === "episode" || input.kind === "canvas") && input.id
              ? { tool: "production_get_artifact_index", input: { kind: input.kind, id: String(input.id), ...(input.snapshot ? { snapshot: input.snapshot } : {}) }, action: "核对原制作对象的 targetId 后定向读取。" }
              : { action: "缺少产物所属 kind/id；取得原制作对象身份后调用 production_get_artifact_index。" }
            : missingModel
        ? { tool: "models_list", input: {} }
        : timeout && taskIds.length
          ? waitTasksAction(taskIds)
          : authFailure
            ? { action: "检查 Backend 地址、Token 和权限后再重试" }
            : { action: "检查 errorContext 后修正输入或连接；不要重复提交完全相同的失败请求" };
  const recoverable = domainCode === "AMBIGUOUS_SEGMENT_ID" || domainCode === "ENGINE_VIDEO_STATUS_UNVERIFIED" || (domainCode === "READ_CURSOR_EXPIRED" && productionNextActions.length > 0) || backendError.code === "SOURCE_FIELDS_UNSUPPORTED" || Boolean(compactOperation) || productionDiagnostics.length > 0 || staleH3Preview || browserDisconnected || assetMissing || taskNotCancellable || productionRunNotFound || productionRunEnded || productionRunNotResumable || h3ClipOccupied || selectionRequired || missingProject || missingTask || missingNode || missingSegment || missingEpisode || missingScene || artifactTargetMissing || missingModel || conflict || timeout || payloadOverflow || cancelled;
  const issueSource = error && typeof error === "object" ? (error as Record<string, unknown>).issues || productionDiagnostics : undefined;
  const issues = Array.isArray(issueSource) ? issueSource.map((issue) => {
    const item = recordOf(issue);
    return { code: String(item.code || "validation_error"), message: safeErrorMessage(new Error(String(item.message || ""))), ...(Array.isArray(item.path) ? { path: item.path } : typeof item.path === "string" ? { path: item.path } : {}), ...(typeof recordOf(item.blockingRun).runId === "string" ? { blockingRun: item.blockingRun } : {}), ...(typeof item.bindingId === "string" ? { bindingId: item.bindingId } : {}), ...(Array.isArray(item.allowedFields) ? { allowedFields: item.allowedFields.filter((field) => typeof field === "string") } : {}),
      // 写操作定位信息：第几个操作、哪个字段、多了哪些键。调用方据此一次改对。
      ...(recordOf(item.resolution).action === "retry_create_with_shared_source" && Array.isArray(item.candidates) ? { resolution: item.resolution, candidates: item.candidates } : {}), ...(typeof item.opIndex === "number" ? { opIndex: item.opIndex } : {}), ...(typeof item.opType === "string" ? { opType: item.opType } : {}), ...(typeof item.fieldPath === "string" ? { fieldPath: item.fieldPath } : {}), ...(Array.isArray(item.unexpectedKeys) ? { unexpectedKeys: item.unexpectedKeys.filter((key) => typeof key === "string") } : {}) };
  }) : [];
  const retryPolicy = domainCode === "ENGINE_VIDEO_STATUS_UNVERIFIED" ? "observe_original" : (domainCode === "ENGINE_VIDEO_RECEIPT_ARCHIVED" || domainCode === "TASK_HISTORY_PRUNED") ? "explicit_new_generation_only" : commandCode === "OPERATION_ID_REUSED" || commandCode === "RECEIPT_UNAVAILABLE" || commandCode === "OPERATION_RECEIPT_UNAVAILABLE" ? "never_with_same_id" : staleH3Preview || domainCode || invalidInput ? "after_input_change" : undefined;
  const availableAction = "tool" in suggestedAction && typeof suggestedAction.tool === "string" && !isToolInProfile(state.profile, suggestedAction.tool)
    ? { action: `恢复入口 ${suggestedAction.tool} 不在当前 ${state.profile} 工具集；需要该操作时新建 /mcp?profile=full 连接并沿原身份恢复。` } : suggestedAction;
  // P7a：统一分级。scope/doNotRetry/fix 由 error-taxonomy 单点判定，
  // 不在各 dispatcher 里手写「这是环境问题」这类字符串。
  const disposition = classifyErrorDisposition({ code, message, tool: toolName });
  return {
    code: disposition.code,
    message: editFailureMessage || message,
    recoverable,
    scope: disposition.scope,
    doNotRetry: disposition.doNotRetry,
    ...(disposition.retryClass ? { retryClass: disposition.retryClass } : {}),
    ...(disposition.fix ? { fix: { ...disposition.fix, ...(domainCode === "ENGINE_VIDEO_STATUS_UNVERIFIED" && backendError.taskId ? { input: { taskId: backendError.taskId } } : {}) } } : {}),
    retryPolicy,
    issues,
    handlerInvoked: typeof recordOf(error).handlerInvoked === "boolean" ? recordOf(error).handlerInvoked as boolean : undefined,
    suggestedAction: availableAction,
    suggestedTool: "tool" in availableAction && typeof availableAction.tool === "string" ? availableAction.tool : undefined,
  };
}

function withTraceId(value: unknown, traceId: string) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>), traceId }
    : { traceId, result: value };
}

type McpToolRegistration = (
  name: string,
  options: unknown,
  handler: (input: Record<string, unknown>, extra: { signal: AbortSignal }) => unknown | Promise<unknown>,
) => ReturnType<McpServer["registerTool"]>;

/**
 * 记录「agent 正在跑哪一段」：任何工具调用落到阶段上就记一笔，
 * 页面据此显示实时提示，不依赖模型自报。
 */
function installMcpStageActivity(server: McpServer) {
  const target = server as unknown as { registerTool: McpToolRegistration };
  const register = target.registerTool.bind(server);
  target.registerTool = (name, options, handler) => register(name, options, async (rawInput, extra) => {
    const result = await handler(rawInput, extra);
    try {
      const input = rawInput as Record<string, unknown>;
      const key = String(input?.dramaId || input?.episodeId || input?.id || "").trim();
      if (key) recordStageActivity(key, name, input);
    } catch { /* 活动记录失败不影响工具结果 */ }
    return result;
  });
}

function installMcpToolProfile(server: McpServer, profile: McpProfile) {
  const target = server as unknown as { registerTool: McpToolRegistration };
  const register = target.registerTool.bind(server);
  target.registerTool = (name, options, handler) => {
    const tool = register(name, options, handler);
    if (!isToolInProfile(profile, name)) tool.disable();
    return tool;
  };
}

/**
 * Wrap the common MCP registration point so collaboration, compatibility and
 * dynamically loaded plugin tools cannot silently miss observability events.
 * Direct canvas tools already have a richer wrapper below, so they are left as-is.
 */
function installMcpToolObservability(
  server: McpServer,
  state: McpSessionState,
  recordEvent: McpEventRecorder,
  backend: ReturnType<typeof createBackendClient>,
) {
  const target = server as unknown as { registerTool: McpToolRegistration };
  const registerTool = target.registerTool.bind(server);
  target.registerTool = (name, options, handler) => {
    if ((BACKEND_CANVAS_TOOLS as readonly string[]).includes(name))
      return registerTool(name, options, handler);
    return registerTool(name, options, async (rawInput, extra) => {
      const input = recordOf(rawInput);
      const traceId = crypto.randomUUID();
      const startedAt = Date.now();
      const inputSummary = { ...summarizeMcpToolInput(input, name, optionalText(mcpInputProjectId(input, state)), state.profile), schemaHash: state.runtimeInfo?.().toolSchemaHash, schemaMode: state.schemaMode };
      await recordMcpObservabilityEvent(recordEvent, {
        sessionId: state.clientId,
        traceId,
        event: "tool.started",
        tool: name,
        projectId: optionalText(mcpInputProjectId(input, state)),
        nodeId: optionalText(mcpInputNodeId(input)),
        inputSummary,
      });
      try {
        let result = await handler(input, extra);
        const value = mcpToolResultValue(result);
        const resultRecord = recordOf(result);
        const valueRecord = recordOf(value);
        if (resultRecord.isError === true || valueRecord.ok === false) {
          const errorRecord = recordOf(valueRecord.error);
          // 业务失败体也带 error.message；取值顺序要覆盖 error 对象、error 字符串和顶层 message，
          // 否则 "ok:false 但没有 error 字段" 的工具只会记下 "MCP 工具执行失败"，真实原因丢失。
          const error = Object.assign(
            new Error(
              String(
                errorRecord.message ||
                  valueRecord.message ||
                  (typeof valueRecord.error === "string" ? valueRecord.error : "") ||
                  "MCP 工具执行失败",
              ),
            ),
            {
              code: typeof errorRecord.code === "string" ? errorRecord.code : undefined,
              status: typeof errorRecord.httpStatus === "number" ? errorRecord.httpStatus : undefined,
              kind: typeof errorRecord.errorKind === "string" ? errorRecord.errorKind : undefined,
            },
          );
          const details = classifyToolError(error, input, state, name);
          const errorContext = mcpToolErrorContext(error, input, state, name);
          await recordMcpObservabilityEvent(recordEvent, {
            sessionId: state.clientId,
            traceId,
            event: "tool.failed",
            tool: name,
            projectId: optionalText(mcpInputProjectId(input, state)),
            nodeId: optionalText(mcpInputNodeId(input)),
            durationMs: Date.now() - startedAt,
            errorCode: optionalText(errorRecord.code) || details.code,
            recoverable:
              typeof errorRecord.recoverable === "boolean"
                ? errorRecord.recoverable
                : details.recoverable,
            suggestedTool: details.suggestedTool,
            inputSummary,
            ...errorContext,
            outputSummary: {
              ...recordOf(errorContext.outputSummary),
              errorCode: optionalText(errorRecord.code) || details.code,
              ...payloadOverflowSummary(error),
            },
          });
        } else {
          const folded = await applyWaitFold(backend, name, input, value, extra.signal);
          if (folded !== value) result = withReplacedToolValue(result, folded);
          const short = applyReadShortCircuit(name, input, folded);
          if (short.value !== folded) result = withReplacedToolValue(result, short.value);
          // 成功返回体也受硬上限约束：超限直接抛错，由下面 catch 记为 tool.failed/OUTPUT_TOO_LARGE。
          enforceToolOutputLimit(name, result);
          await recordMcpObservabilityEvent(recordEvent, {
            sessionId: state.clientId,
            traceId,
            event: "tool.succeeded",
            tool: name,
            durationMs: Date.now() - startedAt,
            inputSummary,
            ...mcpToolResultContext(short.value, input, state, name),
          });
        }
        const traced = withTraceIdInToolResult(result, traceId);
        // Compact identity reads are suitable for programmatic clients. Keep
        // legacy JSON text intact and expose the same object in MCP's standard
        // structuredContent. Large creative payloads retain their text/chunk path.
        const compactIdentityRead = (name === "production_get" && (!input.view || ["summary", "numbering"].includes(String(input.view))))
          || (name === "h3_get_clip" && !input.fields && !input.segmentIds
            && (!Array.isArray(input.include) || input.include.every(value => value === "runtime")));
        const tracedValue = mcpToolResultValue(traced);
        if (compactIdentityRead && tracedValue && typeof tracedValue === "object" && !Array.isArray(tracedValue)) {
          const structured = { ...recordOf(traced), structuredContent: tracedValue };
          if (MAX_TOOL_OUTPUT_BYTES <= 0 || measureToolResultSize(structured).bytes <= MAX_TOOL_OUTPUT_BYTES) return structured;
        }
        return traced;
      } catch (error) {
        const details = classifyToolError(error, input, state, name);
        const errorContext = mcpToolErrorContext(error, input, state, name);
        await recordMcpObservabilityEvent(recordEvent, {
          sessionId: state.clientId,
          traceId,
          event: "tool.failed",
          tool: name,
          projectId: optionalText(mcpInputProjectId(input, state)),
          nodeId: optionalText(mcpInputNodeId(input)),
          durationMs: Date.now() - startedAt,
          errorCode: details.code,
          recoverable: details.recoverable,
          suggestedTool: details.suggestedTool,
          inputSummary,
          ...errorContext,
          outputSummary: {
            ...recordOf(errorContext.outputSummary),
            errorCode: details.code,
            ...payloadOverflowSummary(error),
          },
        });
        return toolErrorResult(
          error,
          name as ToolName,
          input,
          state,
          traceId,
          details,
        );
      }
    });
  };
}

function mcpToolResultValue(result: unknown) {
  const content = recordOf(result).content;
  if (!Array.isArray(content)) return result;
  const text = content
    .map(recordOf)
    .find((item) => item.type === "text" && typeof item.text === "string")?.text;
  if (typeof text !== "string") return result;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function withTraceIdInToolResult(result: unknown, traceId: string) {
  const source = recordOf(result);
  if (!Array.isArray(source.content)) return result;
  const metadata = { ...recordOf(source._meta), traceId };
  let attached = false;
  const content = source.content.map((entry) => {
    const item = recordOf(entry);
    if (attached || item.type !== "text" || typeof item.text !== "string")
      return entry;
    try {
      const value = JSON.parse(item.text);
      attached = true;
      return {
        ...item,
        text: JSON.stringify(withTraceId(value, traceId)),
      };
    } catch {
      return entry;
    }
  });
  return attached ? { ...source, content, _meta: metadata } : { ...source, _meta: metadata };
}

function summarizeMcpToolInput(input: Record<string, unknown>, tool = "", projectId?: string, profile: McpProfile = "full") {
  const size = serializedSize(input);
  const ops = Array.isArray(input.ops)
    ? input.ops.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  const references = Array.isArray(input.referenceNodeIds)
    ? input.referenceNodeIds
    : [];
  const text = [input.prompt, input.text, input.content].find(
    (value) => typeof value === "string",
  );
  return {
    profile,
    ...observeReadRequest(tool, input, projectId),
    parameterKeys: Object.keys(input).sort(),
    inputChars: size.chars,
    inputBytes: size.bytes,
    hasProjectId: Boolean(input.projectId || input.kind === "canvas" && input.id),
    hasNodeId: Boolean(mcpInputNodeId(input)),
    hasTaskId: Boolean(input.taskId),
    hasOperationId: Boolean(input.operationId),
    expectedRevision: typeof input.expectedRevision === "number" ? input.expectedRevision : undefined,
    hasModel: Boolean(input.model),
    mode: typeof input.mode === "string" ? input.mode : undefined,
    textLength: typeof text === "string" ? text.length : 0,
    referenceCount: references.length,
    itemCount: Array.isArray(input.items) ? input.items.length : 0,
    operationCount: ops.length,
    operationTypes: [...new Set(ops.map((op) => String(op.type || "unknown")))],
  };
}

function mcpToolResultContext(
  value: unknown,
  input: Record<string, unknown>,
  state: McpSessionState,
  tool?: string,
): Partial<McpObservabilityEventInput> {
  const result = recordOf(value);
  const size = serializedSize(value);
  const tasks = Array.isArray(result.directTasks)
    ? result.directTasks.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  const firstTask = tasks[0] || {};
  // Only submission tools own task creation. A taskId returned by status,
  // wait, cancel, or ComfyUI lookup is a reference, not a creation receipt.
  const createsTasks = new Set(["canvas_generate_video_batch", "canvas_generate_text", "canvas_generate_image", "canvas_generate_video", "canvas_generate_audio", "canvas_generate_image_batch", "canvas_run_generation"]).has(String(tool || ""));
  const createdTaskIds = createsTasks ? [...new Set([
    ...tasks.map((task) => String(task.taskId || "")).filter(Boolean),
    ...(typeof result.taskId === "string" ? [result.taskId] : []),
  ])] : [];
  const operationResults = Array.isArray(result.operationResults)
    ? result.operationResults
    : [];
  const timings = Object.fromEntries(Object.entries(recordOf(result.timings)).filter(([key, value]) => /^(projectReadMs|compileMs|applyMs|promptBuildMs|queueMs|modelRunMs|archiveMs|elapsedMs)$/.test(key) && typeof value === "number" && Number.isFinite(value)));
  return {
    projectId: optionalText(result.projectId || mcpInputProjectId(input, state)),
    nodeId: optionalText(firstTask.nodeId || result.nodeId || mcpInputNodeId(input)),
    operationId: optionalText(result.operationId),
    taskId: optionalText(firstTask.taskId || result.taskId),
    outputSummary: {
      profile: state.profile,
      ...observeReadResult(String(tool || ""), input, value, String(result.projectId || mcpInputProjectId(input, state) || "") || undefined),
      ...observeTaskReadResult(String(tool || ""), input, value),
      ok: result.ok !== false,
      outputChars: size.chars,
      outputBytes: size.bytes,
      taskCount: createdTaskIds.length,
      createdTaskIds,
      waitsForTasks: tool === "canvas_wait_tasks" || Boolean(result.wait) || input.waitForCompletion === true,
      operationCount: operationResults.length,
      returnedNodeCount: Array.isArray(result.nodes) ? result.nodes.length : undefined,
      ...(tool === "canvas_get_state" ? {
        readView: Array.isArray(input.nodeIds) ? "nodes" : input.view === "graph" ? "graph" : "index",
        projection: typeof input.projection === "string" ? input.projection : undefined,
        requestedNodeCount: Array.isArray(input.nodeIds) ? input.nodeIds.length : 0,
        returnedConnectionCount: Array.isArray(result.connections) ? result.connections.length : 0,
        unchanged: result.unchanged === true,
      } : {}),
      ready: typeof result.ready === "boolean" ? result.ready : undefined,
      ...(Object.keys(timings).length ? { timings } : {}),
      ...(typeof result.elapsedMs === "number" ? { elapsedMs: result.elapsedMs } : {}),
      ...(typeof result.pollCount === "number" ? { pollCount: result.pollCount } : {}),
      ...(typeof result.eventCount === "number" ? { eventCount: result.eventCount } : {}),
      ...(typeof result.waitMode === "string" ? { waitMode: result.waitMode } : {}),
      // 归因用：首次快照命中数与完成比例，用来区分「任务未创建」「部分缺失」和「真的等待不够久」。
      ...(typeof result.firstSnapshotObserved === "number" ? { firstSnapshotObserved: result.firstSnapshotObserved } : {}),
      ...(typeof recordOf(result.progress).ratio === "number" ? { waitRatio: recordOf(result.progress).ratio } : {}),
    },
  };
}

function serializedSize(value: unknown) {
  try {
    const text = JSON.stringify(value) ?? "";
    return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
  } catch {
    return { chars: 0, bytes: 0 };
  }
}

async function recordMcpObservabilityEvent(
  recordEvent: McpEventRecorder,
  event: McpObservabilityEventInput,
) {
  if (event.tool === "mcp_observability_report") return;
  try {
    await recordEvent(event);
  } catch (error) {
    logger.warn("MCP observability event failed", {
      tool: event.tool,
      event: event.event,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function postMcpObservabilityEvent(
  config: ResolvedConfig,
  event: McpObservabilityEventInput,
) {
  const response = await fetch(
    `${config.url.replace(/\/$/, "")}/mcp/observability/events`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(event),
    },
  );
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`);
}

async function fetchMcpObservabilityReport(
  config: ResolvedConfig,
  traceId?: string,
  input: Record<string, unknown> = {},
) {
  const basePath = traceId
    ? `/mcp/observability/traces/${encodeURIComponent(traceId)}`
    : "/mcp/observability/report";
  const query = new URLSearchParams();
  for (const key of ["from", "to", "tool"] as const) if (typeof input[key] === "string" && input[key]) query.set(key, String(input[key]));
  if (input.view === "full") query.set("view", "full");
  const path = `${basePath}${query.size && !traceId ? `?${query}` : ""}`;
  const response = await fetch(`${config.url.replace(/\/$/, "")}${path}`, {
    headers: { authorization: `Bearer ${config.token}` },
  });
  const body = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok)
    throw new Error(String(body.error || `读取 MCP 诊断失败: HTTP ${response.status}`));
  return traceId
    ? { traceId, events: Array.isArray(body.events) ? body.events : [] }
    : recordOf(body.report);
}

function optionalText(value: unknown) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

async function saveCanvasProject(
  config: ReturnType<typeof loadConfig>,
  project: CanvasProject,
): Promise<CanvasProject> {
  const response = await fetch(
    `${config.url.replace(/\/$/, "")}/canvas/projects?token=${encodeURIComponent(config.token)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(project),
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    project?: CanvasProject;
    error?: string;
  };
  if (!response.ok || !body.project)
    throw new Error(body.error || `画布写入失败: HTTP ${response.status}`);
  return body.project;
}

async function applyBackendCanvasOperations(
  config: ReturnType<typeof loadConfig>,
  projectId: string,
  expectedRevision: number | undefined,
  operations: Array<Record<string, unknown>>,
  clientId = `mcp:${process.pid}`,
  operationId: string = crypto.randomUUID(),
  strictRevision = false,
  mcpCommand?: { tool: string; targetId: string; projectId?: string; request: unknown },
  signal?: AbortSignal,
) {
  const response = await fetch(
    `${config.url.replace(/\/$/, "")}${canvasOpsPath(projectId)}?token=${encodeURIComponent(config.token)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify(canvasCommandBody({
        ...(strictRevision ? { expectedRevision, strictRevision: true } : { baseRevision: expectedRevision }),
        operations,
        operationId,
        source: { clientId, kind: "mcp", label: "MCP" },
        ...(mcpCommand ? { mcpCommand } : {}),
      })),
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    project?: CanvasProject;
    operationResults?: unknown[];
    revision?: number;
    error?: string;
    duplicated?: boolean;
    code?: string;
    conflictTargets?: string[];
    committed?: boolean;
    snapshotAvailable?: boolean;
  };
  if (!response.ok || !body.project)
    throw Object.assign(new Error(body.error || `画布操作失败: HTTP ${response.status}`), { code: body.code, status: response.status, expectedRevision, actualRevision: body.revision, revision: body.revision, conflictTargets: body.conflictTargets, committed: body.committed, snapshotAvailable: body.snapshotAvailable });
  return {
    project: body.project,
    operationResults: body.operationResults || [],
    revision: Number(body.revision || body.project.revision || 0),
    operationId,
    duplicated: body.duplicated === true,
  };
}

async function deleteCanvasProject(
  config: ReturnType<typeof loadConfig>,
  id: string,
): Promise<number> {
  const response = await fetch(
    `${config.url.replace(/\/$/, "")}/canvas/projects/${encodeURIComponent(id)}?token=${encodeURIComponent(config.token)}`,
    { method: "DELETE" },
  );
  const body = (await response.json().catch(() => ({}))) as {
    deleted?: number;
    error?: string;
  };
  if (!response.ok)
    throw new Error(body.error || `画布删除失败: HTTP ${response.status}`);
  return Number(body.deleted || 0);
}

/** 按 storageKey 取回媒体二进制（走 Backend 的 /media 读取接口）。 */
async function fetchMediaBuffer(
  config: ReturnType<typeof loadConfig>,
  storageKey: string,
): Promise<Buffer> {
  const base = config.url.replace(/\/$/, "");
  const url = `${base}/media/${encodeURIComponent(storageKey)}?token=${encodeURIComponent(config.token)}`;
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`读取媒体失败（HTTP ${response.status}）：${storageKey}`);
  return Buffer.from(await response.arrayBuffer());
}

/** 本机视频导入：扩展名 → MIME。只接受视频，未知格式不猜。 */
const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".ts": "video/mp2t",
  ".3gp": "video/3gpp",
  ".ogv": "video/ogg",
};

/** 视频体积上限，与 Backend /media/upload-binary 的 100mb 请求体上限一致。 */
const MAX_IMPORT_VIDEO_BYTES = 100 * 1024 * 1024;

type VideoImportSource = { filePath: string; title?: string };
type PreparedVideoImport = { filePath: string; name: string; mimeType: string; data: Buffer; bytes: number };

/** 规范化批量视频输入：接受字符串路径或 {filePath,title} 对象，去重并保序。 */
function normalizeVideoImportSources(input: unknown): VideoImportSource[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error("items 至少传一个本地视频路径");
  if (input.length > 64) throw new Error(`一次最多导入 64 个视频，收到 ${input.length}`);
  const seen = new Set<string>();
  const out: VideoImportSource[] = [];
  for (const [index, entry] of input.entries()) {
    const source: VideoImportSource = typeof entry === "string"
      ? { filePath: entry }
      : { filePath: String((entry as Record<string, unknown>)?.filePath || ""), title: String((entry as Record<string, unknown>)?.title || "") || undefined };
    if (!source.filePath) throw new Error(`items[${index}] 缺少 filePath`);
    const resolved = path.resolve(source.filePath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out;
}

/** 校验并读取一个本地视频文件；不做解码，只做扩展名/体积校验。 */
async function readImportableVideo(source: VideoImportSource): Promise<PreparedVideoImport> {
  const filePath = path.resolve(source.filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = VIDEO_MIME_BY_EXT[ext];
  if (!mimeType) throw new Error(`不支持的视频格式：${ext || "(无扩展名)"}；支持 ${Object.keys(VIDEO_MIME_BY_EXT).join(", ")}`);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw new Error(`找不到文件：${filePath}`);
  }
  if (!stat.isFile()) throw new Error(`不是普通文件：${filePath}`);
  if (stat.size === 0) throw new Error(`文件为空：${filePath}`);
  if (stat.size > MAX_IMPORT_VIDEO_BYTES) {
    throw new Error(`视频超过上限：${filePath}（${(stat.size / 1024 / 1024).toFixed(1)} MiB > ${MAX_IMPORT_VIDEO_BYTES / 1024 / 1024} MiB）`);
  }
  const data = await fs.readFile(filePath);
  return { filePath, name: path.basename(filePath), mimeType, data, bytes: data.length };
}

/** 上传二进制媒体到 Backend，返回 storageKey / url / bytes。 */
async function uploadMediaBinary(
  config: ReturnType<typeof loadConfig>,
  data: Buffer,
  options: {
    name: string;
    mimeType: string;
    category?: "input" | "output" | "library";
    width?: number | null;
    height?: number | null;
  },
): Promise<{ storageKey: string; url: string; bytes: number }> {
  const base = config.url.replace(/\/$/, "");
  const headers: Record<string, string> = {
    "content-type": options.mimeType,
    "x-media-name": encodeURIComponent(options.name),
    "x-media-category": options.category || "output",
  };
  if (options.width) headers["x-media-width"] = String(options.width);
  if (options.height) headers["x-media-height"] = String(options.height);
  const response = await fetch(
    `${base}/media/upload-binary?token=${encodeURIComponent(config.token)}`,
    {
      method: "POST",
      headers,
      body: new Uint8Array(data),
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    media?: { storageKey?: string; url?: string; bytes?: number };
    error?: string;
  };
  if (!response.ok || !body.media?.storageKey)
    throw new Error(body.error || `媒体上传失败: HTTP ${response.status}`);
  return {
    storageKey: String(body.media.storageKey),
    url: String(body.media.url || ""),
    bytes: Number(body.media.bytes || data.length),
  };
}

function registerDirectComfyTools(
  server: McpServer,
  backend: ReturnType<typeof createBackendClient>,
) {
  server.registerTool(
    "comfyui_status",
    {
      description: "检查本地 ComfyUI 连接和系统状态。",
      inputSchema: z.object({}).shape,
    },
    async () => {
      const result = await backend.comfyStatus();
      enforceToolOutputLimit("comfyui_status", result);
      return {
        content: [
          { type: "text", text: JSON.stringify(result) },
        ],
      };
    },
  );
  server.registerTool(
    "comfyui_get_task",
    {
      description: toolDescriptions.comfyui_get_task,
      inputSchema: toolInputSchemas.comfyui_get_task,
    },
    async (rawInput) => {
      const { taskId, view } = toolInputSchemas.comfyui_get_task.parse(rawInput);
      const result = await backend.comfyGetTask(taskId, 0, view);
      const response = view === "summary" ? { task: result.task } : result;
      enforceToolOutputLimit("comfyui_get_task", response);
      return { content: [{ type: "text", text: JSON.stringify(response) }] };
    },
  );
  server.registerTool(
    "comfyui_cancel_task",
    {
      description: toolDescriptions.comfyui_cancel_task,
      inputSchema: z.object({ taskId: z.string() }).shape,
    },
    async ({ taskId }) => {
      const result = await backend.cancelTask(taskId);
      enforceToolOutputLimit("comfyui_cancel_task", result);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result),
          },
        ],
      };
    },
  );
}

/** 工作台、网页导航和对话工具仍需要当前浏览器会话，保留旧协议兼容入口。 */
function registerAgentSessionCompatibilityTools(
  server: McpServer,
  config: ReturnType<typeof loadConfig>,
) {
  const registeredTools =
    (server as unknown as { _registeredTools?: Record<string, unknown> })
      ._registeredTools || {};
  for (const name of toolNames.filter(
    (item) => !BACKEND_OWNED_TOOL_NAMES.has(item) && !item.startsWith("h3_"),
  )) {
    if (registeredTools[name]) continue;
    const schema = toolInputSchemas[name];
    server.registerTool(
      name,
      { description: toolDescriptions[name], inputSchema: schema.shape },
      async (input: Record<string, unknown>) => {
        const response = await fetch(
          `${config.url.replace(/\/$/, "")}/agent/api/tools`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.token}`,
            },
            body: JSON.stringify({ name, input: schema.parse(input) }),
          },
        );
        const body = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          result?: unknown;
          error?: string;
        };
        if (!response.ok || !body.ok)
          throw new Error(
            body.error || `浏览器 Agent 工具调用失败：HTTP ${response.status}`,
          );
        return textResult(body.result);
      },
    );
  }
}

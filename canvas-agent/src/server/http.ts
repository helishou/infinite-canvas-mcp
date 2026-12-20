import { executeDirectorSubagentTool } from "../agent/delegation.js";
import { isProductionTool, executeProductionTool, ProductionReadRestartError } from "../drama/production-tools.js";
export { CanvasSession } from "../canvas/session.js";
import { ZodError } from "zod";
import { toolInputSchemas } from "../canvas/schemas.js";
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import fs from "node:fs";
import { productionWorkspaceRequest } from "../drama/production-workspace-contract.js";
import { assertProductionSourceFields } from "../drama/production-source-fields.js";
import { productionToolPreflight } from "../drama/production-tool-preflight.js";
import path from "node:path";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";

import { runClaudeTurn } from "../agent/claude.js";
import { refreshDramaStageContext } from "../agent/stage-hint.js";
import { HermesAgent, isHermesThread, type HermesSettings } from "../agent/hermes-agent.js";
import { LoopAgent, isLoopThread } from "../agent/loop-agent.js";
import { resolveHermesFavorites, syncHermesProviders } from "../agent/hermes-favorites.js";
import {
  archiveCodexThread,
  CodexSkillLookupError,
  configureCodexSkill,
  generateCodexRulesDraft,
  generateCodexSkillDraft,
  interruptCodexTurn,
  isRecoverableThreadError,
  listCodexModels,
  listCodexSkills,
  listCodexThreads,
  invalidateCodexThreadsCache,
  readCodexThread,
  recordUserInterrupt,
  resolveCodexApproval,
  resolveCodexSkill,
  resumeCodexThread,
  runCodexTurn,
  startCodexThread,
  summarizeCodexThread,
  SKILL_DRAFT_OUTPUT_SCHEMA,
  validateAgentSkillDraft,
  canvasSkillSource,
} from "../agent/codex.js";
import type {
  CodexReasoningEffort,
  CodexSkillSelector,
} from "../agent/codex-protocol.js";
import { messageMetadataStore } from "../agent/message-metadata.js";
import type { AgentAttachment, AgentEmit, AgentPermissionMode } from "../agent/types.js";
import { AGENT_PROTOCOL_VERSION, CanvasSession } from "../canvas/session.js";
import {
  executeCollaborationTool,
  isCollaborationTool,
} from "../canvas/collaboration-tools.js";
import {
  CONFIG_DIR,
  DEFAULT_PORT,
  ensureSiteWorkspace,
  loadConfig,
  saveConfig,
  updateSiteWorkspace,
  type CanvasAgentConfig,
} from "../config.js";
import { logger } from "../utils/logger.js";
import { errorMessage } from "../utils/value.js";
import { productionWriteReceipt } from "../drama/production-read.js";
import { checkVersions } from "../version-check.js";
import { SkillStore, SkillStoreError } from "../skills/store.js";
import { bundledSkillWarnings } from "../skills/bundled.js";
import { learnFromTurn, withLearnedRulesContext, type LearnTurnInput } from "../rules/auto-learn.js";
import { isRuleDraftText, parseRuleDraft, ruleDraftPrompt, ruleDraftToCandidates, RULE_DRAFT_OUTPUT_SCHEMA, type RuleLearnMessage } from "../rules/learn.js";
import { addRuleCandidates, deleteRule, enabledRulesFor, formatRulesContext, readLearnedRules, reviewRule, selectRuleCategories, setAutoLearn, setRuleEnabled, updateRule } from "../rules/store.js";
import {
  backendComfyUi,
  createBackendClient,
  resolveComfyTask,
  type ComfyUiClient,
} from "../runtime/comfy-client.js";
import {
  loadPluginMcpDeclarationsFromBackend,
  savePluginMcpDeclarationsToBackend,
  type PluginMcpDeclaration,
} from "./plugin-mcp.js";
import { startStandaloneCompat } from "./standalone-compat.js";

export type AgentHttpOptions = {
  listen?: boolean;
  backendUrl?: string;
  backendToken?: string;
  /** Backend owns channels and API-backed conversation history. */
  settings?: HermesSettings;
};

export type AgentHttpRuntime = {
  app: Express;
  config: CanvasAgentConfig;
  session: CanvasSession;
  skillStore: SkillStore;
  backend: ReturnType<typeof createBackendClient>;
  comfyUi: ComfyUiClient;
};

/** 创建 Agent Express 应用；嵌入 Backend 时不监听端口。 */
export function createAgentApp(options: AgentHttpOptions = {}): AgentHttpRuntime {
  const config = loadConfig(true);
  const port =
    Number(process.env.PORT) ||
    Number(new URL(config.url).port) ||
    DEFAULT_PORT;
  config.url = `http://127.0.0.1:${port}`;
  saveConfig(config);

  const initialWorkspace = ensureSiteWorkspace(config);
  const skillStore = new SkillStore(initialWorkspace.workspacePath);
  const backendUrl =
    options.backendUrl || config.backendUrl || `http://127.0.0.1:17370`;
  const backend = createBackendClient(backendUrl, {
    ...process.env,
    ...(options.backendToken
      ? { INFINITE_CANVAS_BACKEND_TOKEN: options.backendToken }
      : {}),
  });
  const session = new CanvasSession(initialWorkspace.activeThreadId || "", projectId => backend.post(`/canvas/projects/${encodeURIComponent(projectId)}/mcp-export`, {}));
  const resolveActiveDramaId = async () => {
    const pinned = session.activeDramaId();
    if (pinned) return { dramaId: pinned, source: "session-pinned" as const };
    const projectId = session.focusedCanvasProjectId();
    if (!projectId) return { dramaId: "", source: "none" as const };
    const result = await backend.get<{ context?: { dramaId?: string | null } }>(`/canvas/projects/${encodeURIComponent(projectId)}/production-context`);
    const dramaId = String(result.context?.dramaId || "").trim();
    return { dramaId, source: dramaId ? "browser-focused" as const : "none" as const };
  };
  const hermes = options.settings ? new HermesAgent(options.settings, backend.backendUrl, backend.backendToken) : undefined;
  // 预热 ACP 进程（实测 spawn + initialize + 插件发现约 7 秒）：与 Backend 启动并行，
  // 不能人为再等 2.5 秒——那段等待完全落在用户「画布刚开、第一次对话」的延迟里。
  if (hermes) setTimeout(() => { void hermes.warm(ensureSiteWorkspace(config).workspacePath).catch((error) => logger.warn("Hermes ACP prewarm failed", { error: errorMessage(error) })); }, 0).unref?.();
  const loop = options.settings ? new LoopAgent(options.settings, backend.backendUrl, backend.backendToken) : undefined;
  const useLoop = () => isLoopThread(ensureSiteWorkspace(config).activeThreadId || "");
  const useHermes = () => {
    const id = ensureSiteWorkspace(config).activeThreadId || "";
    return Boolean(hermes && (isHermesThread(id) || !id && hermes.providers().some(provider => provider.kind === "hermes")));
  };
  // 按模型/线程选引擎解析渠道：hermes.providers() 已不含 agent-loop，loop 模型必须走 loop.provider()，
  // 否则 loop 线程会解析不到自己的模型（MODEL_RUNTIME_CHANGED 误判 / 建线走错分支）。
  const resolveAgentProvider = (model: string | undefined, threadId?: string) => {
    if (!model) return undefined;
    if (model.startsWith("loop-") || (threadId !== undefined && isLoopThread(threadId))) return loop?.provider(model);
    return hermes?.provider(model);
  };
  // Codex 会话与 Agent 共用当前已解析的 Backend 连接，不再从用户全局配置猜测端点或密钥。
  process.env.INFINITE_CANVAS_BACKEND_URL = backend.backendUrl;
  process.env.INFINITE_CANVAS_BACKEND_TOKEN = backend.backendToken;
  /** ComfyUI 由 Backend 唯一持有，Agent 只保留协议适配。 */
  const comfyUi: ComfyUiClient = backendComfyUi(backend, () => []);
  /** 将 Agent 事件广播到所属线程或全部网页。 */
  const emit = (type: string, payload: unknown) => {
    const value =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : { value: payload };
    if (type === "skills_changed") {
      session.emitAll(type, value);
      return;
    }
    if (type === "agent_bootstrap" && value.phase === "preheat") {
      if (value.type === "mcp.startup")
        session.updateConversationMcp(
          String(value.name || ""),
          startupStatus(value.status),
          String(value.error || "") || null,
          String(value.failureReason || "") || null,
        );
      if (value.type === "mcp.complete")
        session.completeConversationMcpInventory(mcpInventory(value.services));
    }
    const scope = session.codexBusy
      ? session.codexEventScope
      : { threadId: "", turnId: "", sourceClientId: "" };
    const threadId = String(
      value.threadId ||
        value.thread_id ||
        scope.threadId ||
        ensureSiteWorkspace(config).activeThreadId ||
        "",
    );
    const turnId = String(value.turnId || value.turn_id || scope.turnId || "");
    const sourceClientId = String(
      value.sourceClientId || scope.sourceClientId || "",
    );
    const data = {
      ...value,
      ...(threadId ? { threadId, thread_id: threadId } : {}),
      ...(turnId ? { turnId, turn_id: turnId } : {}),
      ...(sourceClientId ? { sourceClientId } : {}),
    };
    session.trackCodexEvent(type, data);
    threadId
      ? session.emitThread(type, threadId, data)
      : session.emitAll(type, data);
  };
  /** 保存并广播当前站点工作空间的活跃线程。 */
  const setActiveThread = (
    activeThreadId: string,
    payload: Record<string, unknown> = {},
    preserveConversation = false,
  ) => {
    const workspace = updateSiteWorkspace(config, {
      activeThreadId: activeThreadId || undefined,
    });
    if (!preserveConversation)
      session.activateConversation(
        activeThreadId,
        String(payload.sourceClientId || "") || undefined,
      );
    if (!session.codexBusy && session.codexThreadId !== activeThreadId)
      session.setCodexState({ threadId: activeThreadId, turnId: "" });
    session.emitThread("workspace_changed", activeThreadId, {
      ...payload,
      activeThreadId,
      conversation: session.conversationStateSnapshot,
    });
    return workspace;
  };
  let draftThreadStart: Promise<Record<string, unknown>> | null = null;
  let skillDraftRunning = false;
  const prepareDraftThread = (
    clientId: string,
    permission: AgentPermissionMode,
    model?: string,
  ) => {
    if (draftThreadStart) return draftThreadStart;
    const workspace = ensureSiteWorkspace(config);
    // loop/hermes 的 startThread 是同步的，整段 body 可能在没有 await 的情况下跑完；
    // 延后一个微任务启动，draftThreadStart 才先于守卫赋值，同步路径不会被当成「已被取代」而跳过收尾。
    const prepared: Promise<Record<string, unknown>> = Promise.resolve().then(async () => {
      emit("agent_bootstrap", {
        type: "codex.preparing",
        sourceClientId: clientId,
      });
      try {
        const selectedModel = model?.includes("::") ? model : hermes?.defaultModel();
        const provider = resolveAgentProvider(selectedModel);
        const thread = provider?.kind === "codex-cli"
          ? await startCodexThread(emit, workspace.workspacePath, permission, true, provider.model)
          : provider?.kind === "agent-loop"
            ? loop!.startThread(workspace.workspacePath, provider.id)
            : hermes && hermes.providers().length ? hermes.startThread(workspace.workspacePath, selectedModel)
            : await startCodexThread(emit, workspace.workspacePath, permission, true);
        if (provider?.kind === "codex-cli") hermes!.rememberCodexThread(thread.id, provider.id);
        // loop 引擎不走 hermes.prepare，但同样要补一份 MCP 就绪清单，否则 conversationInventoryComplete
        // 永远为 false、会话卡在 preparing（mutation 锁不释放，后续 reset 全被 CONVERSATION_BUSY 拒）。
        // loop 直接进程内用 Backend /mcp 工具，没有单独的 MCP 连接要等，直接报就绪即可。
        if (isLoopThread(thread.id)) {
          emit("agent_bootstrap", { type: "mcp.complete", phase: "preheat", threadId: thread.id, services: [{ name: "infinite-canvas", authStatus: "session" }] });
        }
        if (hermes && isHermesThread(thread.id) && !isLoopThread(thread.id)) await hermes.prepare(thread.id, workspace.workspacePath, emit);
        if (draftThreadStart !== prepared) return thread;
        const threadId = String((thread as Record<string, unknown>).id || "");
        if (threadId && !ensureSiteWorkspace(config).activeThreadId) {
          session.completeConversationPreparation(threadId);
          setActiveThread(
            threadId,
            { emptyThread: true, draftThread: true, sourceClientId: clientId },
            true,
          );
        }
        return thread;
      } catch (error) {
        if (draftThreadStart === prepared) {
          const text = error instanceof Error ? error.message : String(error);
          session.failConversationPreparation(text);
          emit("agent_bootstrap", {
            type: "codex.prepare_failed",
            sourceClientId: clientId,
            error: text,
          });
        }
        throw error;
      } finally {
        if (draftThreadStart === prepared) draftThreadStart = null;
      }
    });
    draftThreadStart = prepared;
    return prepared;
  };
  /** 恢复已有线程并等待完整 MCP 清单，供启动恢复和手动切换共用。 */
  const prepareExistingThread = async (
    threadId: string,
    clientId = "",
    permission: AgentPermissionMode = "request",
  ) => {
    const workspace = ensureSiteWorkspace(config);
    session.beginConversation({
      conversationId: threadId,
      threadId,
      sourceClientId: clientId || undefined,
    });
    emit("agent_bootstrap", {
      type: "codex.preparing",
      threadId,
      sourceClientId: clientId || undefined,
    });
    const result = isLoopThread(threadId) && loop
      ? loop.read(threadId, workspace.workspacePath)
      : hermes && isHermesThread(threadId)
        ? await hermes.prepare(threadId, workspace.workspacePath, emit)
        : await resumeCodexThread(emit, threadId, workspace.workspacePath, permission, true);
    session.completeConversationPreparation(threadId);
    return result;
  };
  const failPreparedConversation = (
    error: unknown,
    threadId: string,
    clientId = "",
  ) => {
    const text = error instanceof Error ? error.message : String(error);
    session.failConversationPreparation(text);
    emit("agent_bootstrap", {
      type: "codex.prepare_failed",
      threadId,
      sourceClientId: clientId || undefined,
      error: text,
    });
  };
  const app = express();
  const agentRoute = (routePath: string) =>
    options.listen === false ? routePath : `/agent${routePath}`;
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100mb" }));
  app.use((req, res, next) => {
    if (!logger.enabled) return next();
    const startedAt = Date.now();
    const url = requestUrl(req, config);
    res.on("finish", () => {
      if (
        req.method === "OPTIONS" ||
        (res.statusCode < 400 &&
          ["/health", "/canvas/state", "/canvas/activate"].includes(
            url.pathname,
          ))
      )
        return;
      logger.debug(`HTTP ${req.method} ${url.pathname}`, {
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
      });
    });
    next();
  });
  if (options.listen !== false)
    app.use((req, res, next) => {
      const url = requestUrl(req, config);
      if (!setCors(req, res, url, config))
        return void res
          .status(403)
          .json({ ok: false, error: "origin not allowed" });
      // OPTIONS 预检请求直接返回，不进入后续 middleware（auth 等会拦截）。
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
    });
  app.get("/health", (_req, res) => res.json(session.health()));
  app.get("/config", (_req, res) =>
    res.json({
      ok: true,
      protocolVersion: AGENT_PROTOCOL_VERSION,
      url: config.url,
      hasToken: true,
    }),
  );
  if (options.listen !== false && process.env.CANVAS_AGENT_SKIP_AUTH !== "1") {
    app.use((req, res, next) => {
      if (validToken(req, requestUrl(req, config), config.token)) return next();
      res.status(401).json({ ok: false, error: "invalid token" });
    });
  }
  app.get("/events", (req, res) => {
    session.openEvents(
      requestUrl(req, config),
      res,
      ensureSiteWorkspace(config).activeThreadId || "",
    );
  });
  app.post("/canvas/state", (req, res) => {
    const clientId = String(req.query.clientId || "") || undefined;
    session.updateState(req.body, clientId);
    const state =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    // 这里仅保存 Agent 的会话投影；画布权威写入由 Web Store 直接经 Backend /ops 完成，
    // 不再把浏览器快照从 Agent 侧全量覆盖回 Backend。
    res.json({ ok: true });
  });
  app.get(agentRoute("/codex/state"), (_req, res) => res.json({ ok: true, runtime: session.runtimeStateSnapshot }));
  app.post("/canvas/activate", (req, res) => {
    // 焦点提示是幂等的：网页重连握手完成前上报会被忽略，由随后的 hello 补发，不作为请求失败。
    res.json({ ok: true, activated: session.activateClient(String(req.query.clientId || "")) });
  });
  app.post("/canvas/result", (req, res) => {
    const ok = session.resolveResult(
      String(req.query.clientId || ""),
      req.body,
    );
    res.status(ok ? 200 : 409).json({ ok });
  });
  app.get(
    "/runtime/status",
    route(async (_req, res) =>
      res.json({
        ok: true,
        sqlite: false,
        node: process.version,
        comfyui: await comfyUi.status(),
        backend: await backend.health(),
      }),
    ),
  );
  app.get(
    "/canvas/projects",
    route(async (_req, res) => {
      res.json({ ok: true, projects: await backend.listCanvasProjects() });
    }),
  );
  app.put("/canvas/projects", (_req, res) => {
    res
      .status(410)
      .json({
        ok: false,
        code: "SNAPSHOT_WRITE_REMOVED",
        error: "已停用整批画布覆盖，请使用画布增量命令",
      });
  });
  app.get(
    "/runtime/generation-logs",
    route(async (req, res) => {
      const status = [
        "queued",
        "running",
        "success",
        "failed",
        "cancelled",
      ].includes(String(req.query.status))
        ? (String(req.query.status) as any)
        : undefined;
      const options = {
        projectId: stringQuery(req.query.projectId),
        nodeId: stringQuery(req.query.nodeId),
        status,
        limit: Number(req.query.limit || 500),
      };
      res.json({
        ok: true,
        logs: (await backend.listGenerationLogs(options)).slice(
          0,
          options.limit,
        ),
      });
    }),
  );
  app.post(
    "/runtime/generation-logs",
    route(async (req, res) => {
      const body = await generationLogBody(req.body, backend);
      if (!body.projectId || !body.platform || !body.startedAt)
        return void res
          .status(400)
          .json({
            ok: false,
            error: "projectId、platform、startedAt 为必填项",
          });
      res
        .status(201)
        .json({
          ok: true,
          log: await backend.createGenerationLog(body as any),
        });
    }),
  );
  app.patch(
    "/runtime/generation-logs/:id",
    route(async (req, res) => {
      const body = await generationLogPatch(req.body, backend);
      res.json({
        ok: true,
        log: await backend.updateGenerationLog(
          routeParam(req.params.id),
          body as any,
        ),
      });
    }),
  );
  app.delete(
    "/runtime/generation-logs",
    route(async (req, res) => {
      const id = stringQuery(req.query.id);
      if (
        !id &&
        !stringQuery(req.query.projectId) &&
        !stringQuery(req.query.nodeId)
      )
        return void res
          .status(400)
          .json({ ok: false, error: "删除日志必须指定范围" });
      res.json({
        ok: true,
        deleted: await backend.deleteGenerationLogs({
          id,
          projectId: stringQuery(req.query.projectId),
          nodeId: stringQuery(req.query.nodeId),
        }),
      });
    }),
  );
  app.post(
    "/runtime/media",
    route(async (req, res) => {
      const name = String(req.body?.name || "media.bin");
      // storageKey 优先：调用方（web/H3 运行器）已把媒体落在总后台 media store 时，
      // 直接复用而不再 base64 下载→重传。缺失时回退到旧的 dataUrl 上传语义。
      const rawStorageKey = req.body?.storageKey;
      const storageKey =
        typeof rawStorageKey === "string" && rawStorageKey.trim()
          ? rawStorageKey.trim()
          : "";
      const dataUrl = String(req.body?.dataUrl || "");
      if (!storageKey && !dataUrl)
        return void res
          .status(400)
          .json({ ok: false, error: "缺少 dataUrl 或 storageKey" });
      res
        .status(201)
        .json({
          ok: true,
          media: await backend.runtimeMediaStore(
            name,
            dataUrl,
            storageKey || undefined,
          ),
        });
    }),
  );
  app.get(
    "/runtime/media-file",
    route(async (req, res) => {
      const file = String(req.query.file || req.query.name || "");
      try {
        // backend media store 按「真实文件名」读（旧 Agent 语义），参数兼容 file/name
        const buffer = Buffer.from(await backend.runtimeMediaRead(file));
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.type(path.extname(file)).send(buffer);
      } catch {
        res.status(404).json({ ok: false, error: "媒体文件不存在" });
      }
    }),
  );
  app.get(
    "/comfy/status",
    route(async (_req, res) =>
      res.json({ ok: true, ...(await comfyUi.status()) }),
    ),
  );
  app.get(
    "/comfy/models",
    route(async (_req, res) =>
      res.json({ ok: true, data: await comfyUi.models() }),
    ),
  );
  app.get(
    "/comfy/media",
    route(async (req, res) => {
      const filename = String(req.query.filename || "");
      if (!filename || filename.includes("..") || filename.includes("\\"))
        return void res
          .status(400)
          .json({ ok: false, error: "媒体文件名无效" });
      const query = new URLSearchParams({
        filename,
        subfolder: String(req.query.subfolder || ""),
        type: String(req.query.type || "output"),
      });
      const response = await fetch(
        `${await comfyUi.getUrl()}/view?${query.toString()}`,
      );
      if (!response.ok) return void res.status(response.status).end();
      res
        .type(
          response.headers.get("content-type") || "application/octet-stream",
        )
        .send(Buffer.from(await response.arrayBuffer()));
    }),
  );
  app.get(
    "/comfy/config",
    route(async (_req, res) =>
      res.json({ ok: true, url: await comfyUi.getUrl() }),
    ),
  );
  app.put(
    "/comfy/config",
    route(async (req, res) =>
      res.json({
        ok: true,
        url: await comfyUi.setUrl(String(req.body?.url || "")),
      }),
    ),
  );
  app.get("/comfy/presets", (_req, res) =>
    res.json({ ok: true, data: comfyUi.presets() }),
  );
  app.post(
    "/comfy/tasks",
    route(async (req, res) =>
      res
        .status(202)
        .json({
          ok: true,
          task: await comfyUi.run(
            String(req.body?.preset || ""),
            objectBody(req.body?.input),
            objectBody(req.body?.params),
            typeof req.body?.comfyUrl === "string"
              ? req.body.comfyUrl
              : undefined,
          ),
        }),
    ),
  );
  app.get(
    "/comfy/tasks/:id",
    route(async (req, res) => {
      try {
        const { task, events } = await resolveComfyTask(
          backend,
          routeParam(req.params.id),
          Number(req.query.after || 0),
        );
        res.json({ ok: true, task, events });
      } catch {
        res.status(404).json({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" });
      }
    }),
  );
  app.post(
    "/comfy/tasks/:id/cancel",
    route(async (req, res) =>
      res.json({
        ok: true,
        task: await comfyUi.cancel(routeParam(req.params.id)),
      }),
    ),
  );
  app.get(
    agentRoute("/attachments/:attachmentId"),
    route(async (req, res) => {
      const attachment = session.getTurnAttachment(
        String(req.query.clientId || ""),
        routeParam(req.params.attachmentId),
      );
      const data = attachment.dataUrl.split(",", 2)[1];
      if (!data) throw new Error("图片附件内容无效");
      res.setHeader("Cache-Control", "no-store");
      res.type(attachment.type).send(Buffer.from(data, "base64"));
    }),
  );
  app.get(
    agentRoute("/message-assets/:messageKey/:assetFile"),
    route(async (req, res) => {
      const asset = await messageMetadataStore.readAsset(
        routeParam(req.params.messageKey),
        routeParam(req.params.assetFile),
      );
      if (!asset)
        return void res
          .status(404)
          .json({ ok: false, error: "message asset not found" });
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      res.type(asset.contentType).send(asset.data);
    }),
  );
  app.post(
    agentRoute("/local-file/reveal"),
    route(async (req, res) => {
      const filePath = String(req.body?.path || "");
      if (!path.isAbsolute(filePath))
        return res
          .status(400)
          .json({ ok: false, error: "文件路径必须是绝对路径" });
      const file = await stat(filePath);
      await revealLocalFile(filePath, file.isDirectory());
      res.json({ ok: true });
    }),
  );
  app.post(
    agentRoute("/local-image"),
    route(async (req, res) => {
      const filePath = String(req.body?.path || "");
      if (
        !path.isAbsolute(filePath) ||
        !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(filePath)
      )
        return res.status(400).json({ ok: false, error: "图片路径无效" });
      const file = await stat(filePath);
      if (!file.isFile())
        return res.status(400).json({ ok: false, error: "图片文件无效" });
      res.setHeader("Cache-Control", "no-store");
      res.type(path.extname(filePath)).send(await readFile(filePath));
    }),
  );
  app.post(
    "/api/tools",
    route(async (req, res) => {
      const name = String(req.body?.name || "");
      const rawInput = objectBody(req.body?.input);
      if (!Object.hasOwn(toolInputSchemas, name)) return void res.status(404).json({ ok: false, error: `Unknown tool: ${name}` });
      const schema = toolInputSchemas[name as keyof typeof toolInputSchemas];
      const input = schema ? schema.parse(rawInput) as Record<string, unknown> : rawInput;
      const blockedProduction = await productionToolPreflight(backend, name, input);
      if (blockedProduction) return void res.json({ ok: true, result: blockedProduction });
      if (name === "director_subagent") return void res.json({ ok: true, result: await executeDirectorSubagentTool(backend, input) });
      if (isProductionTool(name)) return void res.json({ ok: true, result: await executeProductionTool(backend, name, input) });
      const workspaceRequest = productionWorkspaceRequest(name, input);
      if (workspaceRequest) return void res.json({ ok: true, result: workspaceRequest.method === "GET" ? assertProductionSourceFields(await backend.get(workspaceRequest.path), input) : productionWriteReceipt(await backend.post(workspaceRequest.path, workspaceRequest.body), { tool: name, input }) });
      if (isCollaborationTool(name))
        return void res.json({
          ok: true,
          result: await executeCollaborationTool(backend, name, input, {
            clientId: `agent:${process.pid}`,
            kind: "agent",
            label: "Canvas Agent",
          }),
        });
      if (name === "comfyui_status")
        return void res.json({ ok: true, result: await comfyUi.status() });
      if (name === "comfyui_get_task") {
        try {
          const { task } = await resolveComfyTask(
            backend,
            String(input.taskId || ""),
          );
          return void res.json({ ok: true, result: task });
        } catch {
          return void res.json({ ok: true, result: null });
        }
      }
      if (name === "comfyui_cancel_task")
        return void res.json({
          ok: true,
          result: await comfyUi.cancel(String(input.taskId || "")),
        });
      if (name === "drama_set_active_project") {
        const dramaId = String(input.dramaId || "").trim();
        if (dramaId) await backend.getDramaProject(dramaId);
        session.setActiveDramaId(dramaId || null);
        const active = await resolveActiveDramaId();
        return void res.json({ ok: true, result: { ok: true, activeDramaId: active.dramaId || null, source: active.source } });
      }
      if (name === "drama_get_project") {
        const requestedId = String(input.dramaId || "").trim();
        const active = requestedId ? undefined : await resolveActiveDramaId();
        const dramaId = requestedId || active?.dramaId || "";
        if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
        return void res.json({ ok: true, result: await backend.getDramaProject(dramaId, input.view === "full" ? "full" : "summary") });
      }
      if (name === "drama_list_episodes") {
        const requestedId = String(input.dramaId || "").trim();
        const keyword = String(input.keyword || "").trim();
        if (keyword) return void res.json({
          ok: true,
          result: await backend.searchDramaEpisodes(keyword, Number(input.page || 1), Number(input.pageSize || 20), requestedId || undefined),
        });
        const active = requestedId ? undefined : await resolveActiveDramaId();
        const dramaId = requestedId || active?.dramaId || "";
        if (!dramaId) throw new Error("当前网页活动画布没有所属剧目；请打开剧目画布或调用 drama_set_active_project 显式选择");
        return void res.json({
          ok: true,
          result: await backend.listDramaEpisodeSummaries(dramaId, Number(input.page || 1), Number(input.pageSize || 20)),
        });
      }
      if (name === "drama_get_episode")
        return void res.json({
          ok: true,
          result: await backend.getDramaEpisode(String(input.episodeId || ""), input.view === "full" ? "full" : "summary", input.canvasView === "full" ? "full" : "ref"),
        });
      if (name === "drama_create_episode") {
        const { dramaId, ...episode } = input;
        return void res.json({
          ok: true,
          result: await backend.createDramaEpisode(
            String(dramaId || ""),
            episode,
          ),
        });
      }
      if (name === "drama_update_episode") {
        const { episodeId, ...patch } = input;
        return void res.json({
          ok: true,
          result: await backend.updateDramaEpisode(
            String(episodeId || ""),
            patch,
          ),
        });
      }
      if (name === "drama_delete_episode")
        return void res.json({
          ok: true,
          result: await backend.deleteDramaEpisode(
            String(input.episodeId || ""),
          ),
        });
      if (name === "production_diagnose_clips") {
        const params = new URLSearchParams({ offset: String(input.offset ?? 0), pageSize: String(input.pageSize ?? 200) });
        if (input.nodeId) params.set("nodeId", String(input.nodeId));
        if (Array.isArray(input.nodeIds) && input.nodeIds.length) params.set("nodeIds", JSON.stringify(input.nodeIds));
        return void res.json({ ok: true, result: await backend.get(`/canvas/projects/${encodeURIComponent(String(input.projectId))}/h3-diagnose?${params}`) });
      }
      if (name === "production_get_contract") {
        const query = new URLSearchParams();
        if (input.runtimeId) query.set("runtimeId", String(input.runtimeId));
        if (input.operationType) query.set("operationType", String(input.operationType));
        if (input.moduleId) query.set("moduleId", String(input.moduleId));
        if (input.includeRequests) query.set("includeRequests", "true");
        if (input.includePatchFields) query.set("includePatchFields", "true");
        if (input.includeSourceContract) query.set("includeSourceContract", "true");
        return void res.json({ ok: true, result: await backend.get(`/production/contract?${query}`) });
      }
      if (["production_get_clip_refresh", "production_diagnose_bindings"].includes(name)) {
        const base = input.kind === "canvas" ? `/canvas/projects/${encodeURIComponent(String(input.id))}/production` : `/drama/${input.kind === "drama" ? "projects" : input.kind === "scene" ? "scenes" : "episodes"}/${encodeURIComponent(String(input.id))}/production`;
        const params = new URLSearchParams({ view: String(input.view || "status"), offset: String(input.offset || 0), ...(input.pageSize ? { pageSize: String(input.pageSize) } : {}) });
        const result = name === "production_get_clip_refresh" ? await backend.get(`${base}/clip-refreshes/${encodeURIComponent(String(input.operationId))}?${params}`)
          : await backend.get(`${base}/bindings?${new URLSearchParams({ pageSize: String(input.pageSize ?? 20), ...(typeof input.segmentId === "string" ? { segmentId: input.segmentId } : {}), ...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}) })}`);
        return void res.json({ ok: true, result });
      }
      return void res.json({
        ok: true,
        result: await session.callTool(name, input),
      });
    }),
  );
  app.post(
    "/api/plugins/mcp",
    route(async (req, res) => {
      const declarations = Array.isArray(req.body?.plugins)
        ? (req.body.plugins as PluginMcpDeclaration[])
        : [];
      await savePluginMcpDeclarationsToBackend(backend, declarations);
      res.json({
        ok: true,
        plugins: declarations.map((declaration) => ({
          id: declaration.id,
          enabled: declaration.mcp?.enabled ?? false,
        })),
      });
    }),
  );
  app.get(
    "/api/plugins/mcp",
    route(async (_req, res) => {
      res.json({
        ok: true,
        plugins: await loadPluginMcpDeclarationsFromBackend(backend),
      });
    }),
  );
  app.get(agentRoute("/codex/workspace"), (_req, res) => {
    const workspace = ensureSiteWorkspace(config);
    res.json({
      ok: true,
      workspace,
      conversation: session.conversationStateSnapshot,
    });
  });
  app.get(
    agentRoute("/codex/models"),
    route(async (req, res) => {
      const source = String(req.query.source || "");
      if (source === "hermes-catalog") {
        if (!hermes) return void res.status(503).json({ ok: false, error: "Hermes 运行时不可用" });
        const cwd = ensureSiteWorkspace(config).workspacePath;
        try {
          return void res.json({ ok: true, data: await hermes.catalog(cwd) });
        } catch (error) {
          // 目录读不出来要说清原因（hermes 未安装 / ACP 起不来 / 会话建不起来），不能只回 Internal error。
          return void res.status(500).json({ ok: false, error: `Hermes 模型目录读取失败：${error instanceof Error ? error.message : String(error)}` });
        }
      }
      // 列表恒为「本机 Codex 原生模型 + 渠道模型」的并集。
      // 只按当前对话类型给一侧，另一侧已保存的模型会从下拉里消失，表现就是「引擎被还原」。
      const errors: Array<{ message: string }> = [];
      let native: Awaited<ReturnType<typeof listCodexModels>>["data"] = [];
      // 只有真正需要 Codex 原生模型时才调用：Hermes 会话的模型下拉不需要它，
      // 无条件调用会启动本机 Codex app-server，联网不可用时把本接口拖到 5 秒并刷慢操作告警。
      const needsCodexNative = source === "codex" || !useHermes();
      if (needsCodexNative) {
        try { native = (await listCodexModels(emit)).data; }
        catch (error) { errors.push({ message: error instanceof Error ? error.message : "无法读取 Codex CLI 模型列表" }); }
      }
      if (source === "codex") return void res.json({ ok: true, data: native, ...(errors.length ? { errors } : {}) });
      const loopModels = loop ? loop.models().data : [];
      const loopDefault = loopModels.some(entry => entry.isDefault);
      // 只留一个 isDefault：任何渠道已认领默认时，原生行与另一渠道的默认标记都要让位，
      // 否则前端在旧值失效时会退到别的引擎行，看起来像「引擎被还原」。
      const rawChannels = hermes ? hermes.models(native).data : [];
      const channels = loopDefault ? rawChannels.map(entry => ({ ...entry, isDefault: false })) : rawChannels;
      const merged = rawChannels.some(entry => entry.isDefault) || loopDefault
        ? native.map(entry => ({ ...entry, isDefault: false }))
        : native;
      res.json({ ok: true, data: [...merged, ...channels, ...loopModels], ...(errors.length ? { errors } : {}) });
    }),
  );
  app.get(
    agentRoute("/codex/hermes-favorites"),
    route(async (_req, res) => {
      if (!hermes) return void res.status(503).json({ ok: false, error: "Hermes 运行时不可用" });
      const cwd = ensureSiteWorkspace(config).workspacePath;
      try {
        // 目录只用 session/new 的 availableModels：收藏能不能用要按真实目录判断，不能只做字符串拼接。
        const catalog = await hermes.catalog(cwd);
        return void res.json({ ok: true, data: await resolveHermesFavorites(catalog) });
      } catch (error) {
        return void res.status(500).json({ ok: false, error: `Hermes 收藏读取失败：${error instanceof Error ? error.message : String(error)}` });
      }
    }),
  );
  app.post(
    agentRoute("/codex/hermes-favorites/sync"),
    route(async (req, res) => {
      if (!hermes) return void res.status(503).json({ ok: false, error: "Hermes 运行时不可用" });
      const providers = Array.isArray(req.body?.providers) ? (req.body.providers as unknown[]).map((value) => String(value)) : [];
      if (!providers.length) return void res.status(400).json({ ok: false, error: "请提供要同步的 provider" });
      try {
        const result = await syncHermesProviders(providers);
        // 新 provider 只有新的 ACP 进程才会读进目录；正在跑导演回合时先不重启，等本轮结束。
        let restarted = true;
        let restartError = "";
        try {
          await hermes.restart();
        } catch (error) {
          restarted = false;
          restartError = error instanceof Error ? error.message : String(error);
        }
        return void res.json({ ok: true, data: { ...result, restarted, ...(restartError ? { restartError } : {}) } });
      } catch (error) {
        return void res.status(500).json({ ok: false, error: `同步 Hermes 渠道失败：${error instanceof Error ? error.message : String(error)}` });
      }
    }),
  );
  app.get(
    agentRoute("/codex/skills"),
    route(async (req, res) => {
      const forceReload = String(req.query.forceReload || "") === "1" && !session.codexBusy;
      const workspace = ensureSiteWorkspace(config, forceReload);
      const result = useLoop() && loop
        ? await loop.skills(workspace.workspacePath)
        : useHermes()
          ? await hermes!.skills(workspace.workspacePath)
          : await listCodexSkills(emit, workspace.workspacePath, forceReload);
      res.json({
        ok: true,
        data: result.skills.map((skill) => ({
          ...skill,
          managed: skillStore.isManagedPath(skill.path),
        })),
        errors: [...result.errors, ...bundledSkillWarnings(workspace.workspacePath)],
      });
    }),
  );
  app.post(
    agentRoute("/codex/skills/draft"),
    codexMutation(async (req, res) => {
      const workspace = ensureSiteWorkspace(config);
      const source = String(req.body?.source || "");
      if (source !== "conversation" && source !== "canvas")
        return res.status(400).json({ ok: false, error: "Skill 草稿来源无效" });
      const clientId = String(req.body?.clientId || "");
      if (!clientId || !session.hasClient(clientId))
        return res
          .status(409)
          .json({ ok: false, error: "发起提炼的网页已断开，请重新连接后再试" });
      const selectedModel = String(req.body?.model || "") || undefined;
      const selectedProvider = resolveAgentProvider(selectedModel, workspace.activeThreadId || "");
      const currentEngineKind = isLoopThread(workspace.activeThreadId || "") ? "agent-loop" : useHermes() ? "hermes" : "codex-cli";
      if (selectedProvider && selectedProvider.kind !== currentEngineKind) return void res.status(409).json({ ok: false, code: "MODEL_RUNTIME_CHANGED", error: "该模型使用不同的 Agent 运行方式，请先新建对话；原对话已保留" });
      const model = selectedProvider?.kind === "codex-cli" ? selectedProvider.model : selectedModel;
      const effort = reasoningEffort(req.body?.effort);
      const previousCodexState = session.codexStateSnapshot;
      skillDraftRunning = true;
      try {
        if (source === "conversation") {
          const threadId = String(req.body?.threadId || "");
          if (!threadId)
            return res
              .status(409)
              .json({ ok: false, error: "当前没有可提炼的对话" });
          if (threadId !== (workspace.activeThreadId || ""))
            return res
              .status(409)
              .json({
                ok: false,
                error: "当前对话已在其他页面切换，请同步后重试",
              });
          const history = hermes && isHermesThread(threadId) ? hermes.read(threadId, workspace.workspacePath) : await readCodexThread(emit, threadId, workspace.workspacePath);
          if (
            !history.messages.some(
              (message) => message.role === "user" && message.turnId,
            )
          )
            return res
              .status(409)
              .json({ ok: false, error: "当前对话还没有可提炼的已完成内容" });
          session.setCodexState(
            { busy: true, threadId, turnId: "" },
            { preserveReplay: true },
          );
          const data = hermes && isHermesThread(threadId)
            ? await generateLlmSkillDraft(history.messages.filter(message => ["user", "assistant"].includes(message.role)).map(message => ({ role: message.role, text: message.text })), model, effort)
            : await generateCodexSkillDraft(emit, workspace.workspacePath, { source, threadId, model, effort });
          if (!session.hasClient(clientId))
            return res
              .status(409)
              .json({
                ok: false,
                error: "发起提炼的网页已断开，请重新连接后再试",
              });
          return res.json({ ok: true, data });
        }
        const snapshot = session.canvasStateForClient(clientId);
        if (
          !snapshot ||
          (snapshot as Record<string, unknown>).hasCanvas === false
        )
          return res
            .status(409)
            .json({ ok: false, error: "当前页面没有可提炼的画布" });
        session.setCodexState(
          { busy: true, threadId: workspace.activeThreadId || "", turnId: "" },
          { preserveReplay: true },
        );
        const data = useHermes()
          ? await generateLlmSkillDraft(canvasSkillSource(snapshot), model, effort)
          : await generateCodexSkillDraft(emit, workspace.workspacePath, { source, snapshot, model, effort });
        if (!session.hasClient(clientId))
          return res
            .status(409)
            .json({
              ok: false,
              error: "发起提炼的网页已断开，请重新连接后再试",
            });
        return res.json({ ok: true, data });
      } finally {
        skillDraftRunning = false;
        session.setCodexState(previousCodexState, { preserveReplay: true });
      }
    }),
  );
  async function generateLlmSkillDraft(source: unknown, model?: string, effort?: string) {
    const result = await hermes!.structured({ cwd: ensureSiteWorkspace(config).workspacePath, model, effort, schema: SKILL_DRAFT_OUTPUT_SCHEMA, onThread: () => {},
      prompt: `根据以下已完成内容提炼可编辑的通用 Skill。只保存稳定、可复用的步骤、约束和输出要求，不记录一次性结果或日志。instructions 不含 frontmatter。defaultPrompt 必须引用 $name；shortDescription 为空或 25–64 字符。禁止本地路径、外部 URL、节点身份和任何敏感凭证。\n${JSON.stringify(source)}` });
    return validateAgentSkillDraft(result.output);
  }
  /** 规则提炼的结构化输出：Hermes 与 Codex 共用同一份 prompt/schema，输出格式一致。 */
  async function structuredRuleDraft(prompt: string, options: { model?: string; effort?: CodexReasoningEffort; hermesThread: boolean; loopThread?: boolean }) {
    const cwd = ensureSiteWorkspace(config).workspacePath;
    if (options.hermesThread && hermes) {
      const result = await hermes.structured({ cwd, model: options.model, effort: options.effort, schema: RULE_DRAFT_OUTPUT_SCHEMA, onThread: () => {}, prompt });
      return result.output;
    }
    // loop 引擎回合轮末提炼必须走 loop.structured；此前落到 Codex 分支会用主模型再跑一轮且不兼容。
    if (options.loopThread && loop) {
      const result = await loop.structured({ cwd, model: options.model, schema: RULE_DRAFT_OUTPUT_SCHEMA, onThread: () => {}, prompt });
      return result.output;
    }
    return await generateCodexRulesDraft(emit, cwd, { prompt, model: options.model, effort: options.effort });
  }

  app.get(
    agentRoute("/rules"),
    route(async (_req, res) => {
      res.json({ ok: true, data: await readLearnedRules() });
    }),
  );
  app.post(
    agentRoute("/rules/settings"),
    codexMutation(async (req, res) => {
      if (typeof req.body?.autoLearn !== "boolean") return void res.status(400).json({ ok: false, error: "自动提炼开关无效" });
      const autoLearn = await setAutoLearn(req.body.autoLearn);
      session.emitAll("rules_changed", { autoLearn });
      res.json({ ok: true, data: { autoLearn } });
    }),
  );
  app.post(
    agentRoute("/rules/learn"),
    codexMutation(async (req, res) => {
      const messages = Array.isArray(req.body?.messages)
        ? (req.body.messages as unknown[]).filter((item): item is RuleLearnMessage => Boolean(item && typeof item === "object" && ["user", "assistant"].includes(String((item as RuleLearnMessage).role)) && typeof (item as RuleLearnMessage).text === "string")).slice(-20)
        : [];
      if (!messages.some((message) => message.role === "user")) return void res.status(400).json({ ok: false, error: "请提供至少一条用户消息" });
      const state = await readLearnedRules();
      const prompt = ruleDraftPrompt({ messages, existingStatements: state.rules.map((rule) => rule.statement) });
      const effort = reasoningEffort(req.body?.effort);
      const raw = await structuredRuleDraft(prompt, { model: String(req.body?.model || "") || undefined, effort, hermesThread: useHermes() });
      const draft = typeof raw === "string" ? parseRuleDraft(raw) : parseRuleDraft(JSON.stringify(raw));
      const added = await addRuleCandidates(ruleDraftToCandidates(draft), String(req.body?.threadId || ""));
      session.emitAll("rules_changed", { added: added.length, summary: draft.summary });
      res.json({ ok: true, data: { summary: draft.summary, added: added.map((rule) => rule.id) } });
    }),
  );
  app.post(
    agentRoute("/rules/:id/review"),
    codexMutation(async (req, res) => {
      const action = String(req.body?.action || "");
      if (action !== "accept" && action !== "ignore") return void res.status(400).json({ ok: false, error: "复核动作无效" });
      const rule = await reviewRule(routeParam(req.params.id), action);
      if (!rule) return void res.status(404).json({ ok: false, error: "找不到指定规则" });
      session.emitAll("rules_changed", { id: rule.id, action });
      res.json({ ok: true, data: rule });
    }),
  );
  app.post(
    agentRoute("/rules/:id/enabled"),
    codexMutation(async (req, res) => {
      if (typeof req.body?.enabled !== "boolean") return void res.status(400).json({ ok: false, error: "规则启用状态无效" });
      const rule = await setRuleEnabled(routeParam(req.params.id), req.body.enabled);
      if (!rule) return void res.status(404).json({ ok: false, error: "找不到指定规则" });
      session.emitAll("rules_changed", { id: rule.id, enabled: rule.enabled });
      res.json({ ok: true, data: rule });
    }),
  );
  app.post(
    agentRoute("/rules/:id"),
    codexMutation(async (req, res) => {
      const rule = await updateRule(routeParam(req.params.id), req.body || {});
      if (!rule) return void res.status(404).json({ ok: false, error: "找不到指定规则" });
      session.emitAll("rules_changed", { id: rule.id, updated: true });
      res.json({ ok: true, data: rule });
    }),
  );
  app.delete(
    agentRoute("/rules/:id"),
    codexMutation(async (req, res) => {
      const removed = await deleteRule(routeParam(req.params.id));
      if (!removed) return void res.status(404).json({ ok: false, error: "找不到指定规则" });
      session.emitAll("rules_changed", { id: routeParam(req.params.id), removed: true });
      res.json({ ok: true });
    }),
  );
  app.get(
    agentRoute("/codex/skills/:name"),
    route(async (req, res) => {
      res.json({
        ok: true,
        data: await skillStore.get(routeParam(req.params.name)),
      });
    }),
  );
  app.post(
    agentRoute("/codex/skills"),
    codexMutation(async (req, res) => {
      const data = await skillStore.create(req.body);
      session.emitAll("skills_changed", { forceReload: true });
      res.status(201).json({ ok: true, data });
    }),
  );
  app.post(
    agentRoute("/codex/skills/:name/enabled"),
    codexMutation(async (req, res) => {
      if (typeof req.body?.enabled !== "boolean")
        return res.status(400).json({ ok: false, error: "Skill 启用状态无效" });
      const workspace = ensureSiteWorkspace(config);
      const selector = skillSelector(req.body);
      if (selector.name !== routeParam(req.params.name))
        return res.status(400).json({ ok: false, error: "Skill 选择无效" });
      const data = useHermes()
        ? await hermes!.configureSkill(workspace.workspacePath, selector, req.body.enabled)
        : await configureCodexSkill(emit, workspace.workspacePath, selector, req.body.enabled);
      session.emitAll("skills_changed", { forceReload: true });
      res.json({ ok: true, data });
    }),
  );
  app.post(
    agentRoute("/codex/skills/:name/delete"),
    codexMutation(async (req, res) => {
      if (useHermes()) return void res.status(400).json({ ok: false, error: "Hermes 技能由 Hermes 自己管理（~/.hermes/skills 或工作区 .agents/skills），画布不代删；需要卸载用 hermes skills uninstall。" });
      await skillStore.delete(
        routeParam(req.params.name),
        String(req.body?.expectedRevision || ""),
      );
      session.emitAll("skills_changed", { forceReload: true });
      res.json({ ok: true });
    }),
  );
  app.post(
    agentRoute("/codex/skills/:name"),
    codexMutation(async (req, res) => {
      if (useHermes()) return void res.status(400).json({ ok: false, error: "Hermes 技能直接改文件（SKILL.md），画布不代编辑；请在 Hermes 里用 skill_manage 或直接编辑。" });
      const data = await skillStore.update(
        routeParam(req.params.name),
        req.body,
      );
      session.emitAll("skills_changed", { forceReload: true });
      res.json({ ok: true, data });
    }),
  );
  app.get(
    agentRoute("/codex/threads"),
    route(async (req, res) => {
      const workspace = ensureSiteWorkspace(config);
      // 历史面板要看到「所有」对话：Hermes 与 Codex 各存一套索引，按当前引擎二选一会让另一边凭空消失。
      const searchTerm = String(req.query.searchTerm || "");
      const source = String(req.query.source || "");
      // 只请求 Hermes 一侧时不要拉 Codex：无条件 listCodexThreads 会启动本机
      // Codex app-server，联网不可用时把本接口拖到 5 秒并刷慢操作告警。
      const codexThreads = source === "hermes" || source === "llm" || source === "loop"
        ? { data: [] as unknown[], nextCursor: null }
        : await listCodexThreads(emit, { cwd: workspace.workspacePath, searchTerm }).catch(() => ({ data: [], nextCursor: null }) as { data: unknown[]; nextCursor: null });
      const hermesThreads = hermes ? hermes.list(workspace.workspacePath, searchTerm) : { data: [] as unknown[], nextCursor: null };
      const loopThreads = loop ? loop.list(workspace.workspacePath, searchTerm) : { data: [] as unknown[], nextCursor: null };
      const result = source === "codex"
        ? codexThreads
        : source === "llm" || source === "hermes"
          ? hermesThreads
          : source === "loop"
            ? loopThreads
            : {
                data: [...(codexThreads.data || []), ...((hermesThreads.data || []) as unknown[]), ...((loopThreads.data || []) as unknown[])].sort((left, right) => Number((right as { updatedAt?: number }).updatedAt || 0) - Number((left as { updatedAt?: number }).updatedAt || 0)),
                nextCursor: null,
              };
      res.json({
        ok: true,
        workspace,
        conversation: session.conversationStateSnapshot,
        ...result,
      });
    }),
  );
  app.post(
    agentRoute("/codex/threads/new"),
    codexMutation(async (req, res) => {
      const clientId = String(req.body?.clientId || "");
      session.beginConversation({ sourceClientId: clientId });
      setActiveThread(
        "",
        { emptyThread: true, draftThread: true, sourceClientId: clientId },
        true,
      );
      const thread = await prepareDraftThread(
        clientId,
        permissionMode(req.body?.permissionMode),
        String(req.body?.model || "") || undefined,
      );
      res.json({
        ok: true,
        workspace: ensureSiteWorkspace(config),
        conversation: session.conversationStateSnapshot,
        thread: summarizeCodexThread(thread),
        messages: [],
      });
    }),
  );
  app.post(
    agentRoute("/codex/threads/reset"),
    codexMutation(async (req, res) => {
      const clientId = String(req.body?.clientId || "");
      session.beginConversation({ sourceClientId: clientId });
      setActiveThread(
        "",
        { emptyThread: true, draftThread: true, sourceClientId: clientId },
        true,
      );
      await prepareDraftThread(
        clientId,
        permissionMode(req.body?.permissionMode),
        String(req.body?.model || "") || undefined,
      );
      res.json({
        ok: true,
        workspace: ensureSiteWorkspace(config),
        conversation: session.conversationStateSnapshot,
      });
    }),
  );
  app.get(
    agentRoute("/codex/threads/:threadId"),
    route(async (req, res) => {
      const workspace = ensureSiteWorkspace(config);
      const threadId = routeParam(req.params.threadId);
      const result = isLoopThread(threadId) && loop
        ? loop.read(threadId, workspace.workspacePath)
        : hermes && isHermesThread(threadId)
          ? hermes.read(threadId, workspace.workspacePath)
          : await readCodexThread(emit, threadId, workspace.workspacePath);
      const selectedModel = !isHermesThread(threadId) && !isLoopThread(threadId) ? hermes?.codexThreadModel(threadId) : undefined;
      const thread = result.thread && typeof result.thread === "object"
        ? { ...result.thread, ...(selectedModel ? { model: selectedModel } : {}) }
        : result.thread;
      res.json({
        ok: true,
        workspace,
        conversation: session.conversationStateSnapshot,
        ...result,
        ...(thread ? { thread } : {}),
      });
    }),
  );
  app.post(agentRoute("/codex/history/ack"), (req, res) => {
    const threadId = String(req.body?.threadId || "");
    const turnIds = Array.isArray(req.body?.turnIds)
      ? req.body.turnIds.map(String)
      : [];
    session.acknowledgeCodexHistory(threadId, turnIds);
    res.json({ ok: true });
  });
  app.post(
    agentRoute("/codex/threads/:threadId/resume"),
    codexMutation(async (req, res) => {
      const threadId = routeParam(req.params.threadId);
      const clientId = String(req.body?.clientId || "");
      try {
        const result = await prepareExistingThread(
          threadId,
          clientId,
          permissionMode(req.body?.permissionMode),
        );
        const nextWorkspace = setActiveThread(
          threadId,
          { sourceClientId: clientId },
          true,
        );
        res.json({
          ok: true,
          workspace: nextWorkspace,
          conversation: session.conversationStateSnapshot,
          ...result,
        });
      } catch (error) {
        failPreparedConversation(error, threadId, clientId);
        throw error;
      }
    }),
  );
  app.post(
    agentRoute("/codex/threads/:threadId/delete"),
    codexMutation(async (req, res) => {
      const workspace = ensureSiteWorkspace(config);
      const threadId = routeParam(req.params.threadId);
      if (isLoopThread(threadId) && loop) loop.archive(threadId, workspace.workspacePath);
      else if (hermes && isHermesThread(threadId)) hermes.archive(threadId, workspace.workspacePath);
      else await archiveCodexThread(emit, threadId, workspace.workspacePath);
      const nextWorkspace = setActiveThread(
        workspace.activeThreadId === threadId
          ? ""
          : workspace.activeThreadId || "",
        { sourceClientId: String(req.body?.clientId || "") },
      );
      res.json({
        ok: true,
        workspace: nextWorkspace,
        conversation: session.conversationStateSnapshot,
      });
    }),
  );
  app.post(
    agentRoute("/codex/turn"),
    codexMutation(async (req, res) => {
      // 会话初始化（Hermes 侧建 Agent ≈3.8s）还没结束时，先等这一轮建完再继续；
      // 直接 409 会让用户白点一次，前端也没法在初始化期间发送。
      if (draftThreadStart && session.conversationStateSnapshot.status === "preparing") {
        await draftThreadStart.catch(() => undefined);
      }
      const attachments = Array.isArray(req.body?.attachments)
        ? (req.body.attachments as AgentAttachment[])
        : [];
      const workspace = ensureSiteWorkspace(config);
      const prompt = String(req.body?.prompt || "");
      if (!prompt.trim())
        return res.status(400).json({ ok: false, error: "请输入任务内容" });
      const clientId = String(req.body?.clientId || "");
      if (!clientId || !session.hasClient(clientId))
        return res
          .status(409)
          .json({ ok: false, code: "CLIENT_DISCONNECTED", error: "发起任务的网页已断开，请重新连接后再试" });
      const requestedThreadId = String(req.body?.threadId || "");
      const activeThreadId = workspace.activeThreadId || "";
      const conversation = session.conversationStateSnapshot;
      const requestedConversationId = String(req.body?.conversationId || "");
      const expectedRevision = Number(req.body?.expectedRevision || 0);
      if (
        requestedThreadId !== activeThreadId ||
        conversation.threadId !== activeThreadId ||
        (requestedConversationId &&
          requestedConversationId !== conversation.conversationId) ||
        (expectedRevision && expectedRevision !== conversation.revision)
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            code: "CONVERSATION_STALE",
            error: "当前会话已切换，已同步最新状态，请确认后重试",
            state: conversation,
          });
      }
      if (
        !activeThreadId ||
        !["ready", "warning"].includes(conversation.status)
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            code: "CONVERSATION_NOT_READY",
            error: "Agent 对话仍在初始化，请等待 MCP 加载完成",
            state: conversation,
          });
      }
      const selectedModel = String(req.body?.model || "") || undefined;
      const selectedProvider = resolveAgentProvider(selectedModel, workspace.activeThreadId || "");
      const currentEngineKind = isLoopThread(workspace.activeThreadId || "") ? "agent-loop" : useHermes() ? "hermes" : "codex-cli";
      if (selectedProvider && selectedProvider.kind !== currentEngineKind) return void res.status(409).json({ ok: false, code: "MODEL_RUNTIME_CHANGED", error: "该模型使用不同的 Agent 运行方式，请先新建对话；原对话已保留" });
      const model = selectedProvider?.kind === "codex-cli" ? selectedProvider.model : selectedModel;
      const effort = reasoningEffort(req.body?.effort);
      // Refresh protected Skill mirrors only at the boundary of an accepted, idle turn.
      if (!session.codexBusy) ensureSiteWorkspace(config, true);
      const skill =
        req.body?.skill === undefined
          ? undefined
          : useHermes()
            ? await hermes!.resolveSkill(workspace.workspacePath, skillSelector(req.body.skill), true)
            : await resolveCodexSkill(emit, workspace.workspacePath, skillSelector(req.body.skill), true);
      const messageId = String(req.body?.messageId || Date.now());
      const messageText = String(
        req.body?.messageText ||
          prompt ||
          `发送了 ${attachments.length} 张图片`,
      );
      const messageMetadata = await messageMetadataStore.recordPending(
        messageId,
        req.body?.messageMetadata,
      );
      let threadId = activeThreadId;
      logger.info("Agent turn accepted", {
        threadId: req.body?.threadId,
        model: model || "default",
        reasoningEffort: effort || "default",
        promptLength: prompt.length,
        attachmentCount: attachments.length,
      });
      session.bindClient(clientId);
      session.markConversationRunning(threadId);
      session.setCodexState({ busy: true, threadId, turnId: "" });
      try {
        let turnId = "";
        const attachmentRefs = session.setTurnAttachments(
          clientId,
          attachments,
        );
        session.emitThread("chat_message", threadId, {
          sourceClientId: clientId,
          message: {
            id: `${threadId}:pending:synthetic:user`,
            itemId: "synthetic:user",
            clientMessageId: messageId,
            threadId,
            turnId: "",
            role: "user",
            text: messageText,
            ...messageMetadata,
          },
        });
        let chatTurnId = "";
        /** 将包装层日志和兜底错误固定广播到当前 turn。 */
        const lifecycleEmit = (type: string, payload: unknown) => {
          const value =
            payload && typeof payload === "object" && !Array.isArray(payload)
              ? (payload as Record<string, unknown>)
              : { value: payload };
          // 只留本轮用户原话与导演回复，用于轮末自动提炼；流式中重复的文本按最后一条覆盖。
          // 提炼自身的 JSON 回包（Hermes 结构化回合串台时）绝不入转录，且同条目去重，避免流式增量/final 重复灌入把用户原话从尾窗挤掉。
          const pushLearnMessage = (text: string) => {
            if (!text.trim() || isRuleDraftText(text)) return;
            const last = turnMessages[turnMessages.length - 1];
            if (last?.role === "assistant" && last.text === text) return;
            turnMessages.push({ role: "assistant", text });
            if (turnMessages.length > 8) turnMessages.splice(1, 1);
          };
          if (type === "agent_event") {
            const item = value.item as { type?: string; text?: unknown } | undefined;
            if (item && typeof item.text === "string" && /agent_message|assistant/i.test(String(item.type || ""))) {
              pushLearnMessage(item.text);
            }
          }
          if (type === "chat_message") {
            const message = value.message as { role?: string; text?: unknown } | undefined;
            if (message?.role === "assistant" && typeof message.text === "string") {
              pushLearnMessage(message.text);
            }
          }
          const eventThreadId = String(
            value.threadId || value.thread_id || threadId,
          );
          const eventTurnId = String(value.turnId || value.turn_id || turnId);
          const sourceClientId = String(value.sourceClientId || clientId);
          session.emitThread(type, eventThreadId, {
            ...value,
            threadId: eventThreadId,
            thread_id: eventThreadId,
            ...(eventTurnId
              ? { turnId: eventTurnId, turn_id: eventTurnId }
              : {}),
            ...(sourceClientId ? { sourceClientId } : {}),
          });
        };
        const loopTurn = Boolean(loop && isLoopThread(threadId));
        const hermesTurn = Boolean(hermes && isHermesThread(threadId) && !loopTurn);
        const stageContext = await refreshDramaStageContext(String(session.canvasStateForClient(clientId)?.projectId || ""));
        const rulesState = await readLearnedRules();
        const rulesContext = formatRulesContext(enabledRulesFor(selectRuleCategories(prompt, stageContext), rulesState.rules));
        const contextText = rulesContext ? `${stageContext ? `${stageContext}\n\n` : ""}${rulesContext}` : String(stageContext || "");
        const runTurn = loopTurn
          ? (prompt: string, lifecycleEmit: AgentEmit, attachments: AgentAttachment[] = [], options: Parameters<typeof runCodexTurn>[3] = {}) => loop!.run(prompt, lifecycleEmit, attachments, { ...options, contextText }, String(session.canvasStateForClient(clientId)?.projectId || "") || undefined)
          : hermesTurn
            ? (prompt: string, lifecycleEmit: AgentEmit, attachments: AgentAttachment[] = [], options: Parameters<typeof runCodexTurn>[3] = {}) => hermes!.run(prompt, lifecycleEmit, attachments, { ...options, contextText }, String(session.canvasStateForClient(clientId)?.projectId || "") || undefined)
            : runCodexTurn;
        const turnMessages: RuleLearnMessage[] = [{ role: "user", text: messageText }];
        let turnReleased = false;
        const releaseTurn = () => {
          if (turnReleased) return false;
          turnReleased = true;
          if (!turnId)
            void messageMetadataStore.remove(messageId, threadId).catch((error) =>
              logger.warn("Failed to remove unbound message metadata", {
                clientMessageId: messageId, error,
              }),
            );
          session.clearTurnAttachments(clientId);
          if (clientId) session.releaseClient(clientId);
          session.setCodexState({ busy: false, threadId, turnId });
          session.finishConversationRun(threadId);
          return true;
        };
        void runTurn(
          withLearnedRulesContext(withAttachmentContext(prompt, attachmentRefs), hermesTurn ? "" : contextText),
          lifecycleEmit,
          attachments,
          {
            threadId,
            cwd: workspace.workspacePath,
            permissionMode: permissionMode(req.body?.permissionMode),
            model,
            effort,
            ...(skill ? { skill: { name: skill.name, path: skill.path } } : {}),
            messageText,
            appEmit: emit,
            onStart: () => session.bindClient(clientId),
            onThread: (actualThreadId) => {
              if (selectedProvider?.kind === "codex-cli") hermes!.rememberCodexThread(actualThreadId, selectedProvider.id);
              const threadChanged = actualThreadId !== threadId;
              void messageMetadataStore
                .bindThread(messageId, actualThreadId)
                .catch((error) =>
                  logger.warn("Failed to bind message metadata to thread", {
                    clientMessageId: messageId,
                    threadId: actualThreadId,
                    error,
                  }),
                );
              if (actualThreadId !== threadId) {
                threadId = actualThreadId;
                setActiveThread(threadId, {
                  emptyThread: true,
                  sourceClientId: clientId,
                });
              }
              session.markConversationRunning(threadId);
              session.setCodexState({ busy: true, threadId, turnId: "" });
              if (threadChanged) {
                session.emitThread("chat_message", threadId, {
                  sourceClientId: clientId,
                  message: {
                    id: `${threadId}:pending:synthetic:user`,
                    itemId: "synthetic:user",
                    clientMessageId: messageId,
                    threadId,
                    turnId: "",
                    role: "user",
                    text: messageText,
                    ...messageMetadata,
                  },
                });
              }
            },
            onTurn: (actualTurnId) => {
              turnId = actualTurnId;
              void messageMetadataStore
                .bindTurn(messageId, threadId, turnId)
                .catch((error) =>
                  logger.warn("Failed to bind message metadata to turn", {
                    clientMessageId: messageId,
                    threadId,
                    turnId,
                    error,
                  }),
                );
              if (chatTurnId !== turnId) {
                chatTurnId = turnId;
                session.emitThread("chat_message", threadId, {
                  turnId,
                  sourceClientId: clientId,
                  message: {
                    id: `${threadId}:${turnId}:synthetic:user`,
                    itemId: "synthetic:user",
                    clientMessageId: messageId,
                    threadId,
                    turnId,
                    role: "user",
                    text: messageText,
                    ...messageMetadata,
                  },
                });
              }
              logger.info("Agent turn started", {
                threadId,
                turnId,
                model: model || "default",
                reasoningEffort: effort || "default",
              });
              session.setCodexState({ busy: true, threadId, turnId });
            },
            onFinish: () => {
              if (!releaseTurn()) return;
              logger.info("Agent turn finished", { threadId, turnId });
              // 轮末自动提炼不阻塞对话；写候选失败的日志不影响已完成的制作结果。
              setTimeout(() => {
                void (async () => {
                  const input: LearnTurnInput = {
                    messages: turnMessages.slice(-8),
                    threadId,
                    structured: async (learnPrompt) => await structuredRuleDraft(learnPrompt, {
                      model,
                      effort,
                      hermesThread: isHermesThread(threadId),
                      loopThread: isLoopThread(threadId),
                    }),
                  };
                  const result = await learnFromTurn(input);
                  logger.info("Automatic rule learning finished", { threadId, added: result.added, summary: result.summary });
                  if (result.added) session.emitAll("rules_changed", { added: result.added, summary: result.summary, threadId });
                  if (result.added) logger.info("Learned rule candidates", { threadId, added: result.added });
                })().catch((error) => logger.warn("Automatic rule learning failed", { threadId, error: errorMessage(error) }));
              }, 800).unref?.();
            },
          },
        ).catch((error: unknown) => {
          // This route has already returned acceptance. Runners normally publish
          // their own error and finish in finally; startup failures can reject
          // before either callback. Never let a late rejection escape the server.
          logger.warn("Accepted Agent turn rejected", { threadId, turnId, error: errorMessage(error) });
          if (turnReleased) return;
          lifecycleEmit("agent_error", { message: errorMessage(error) });
          releaseTurn();
        });
        res.json({ ok: true, threadId });
      } catch (error) {
        await messageMetadataStore
          .remove(messageId, threadId)
          .catch((metadataError) =>
            logger.warn("Failed to remove rejected message metadata", {
              clientMessageId: messageId,
              error: metadataError,
            }),
          );
        session.releaseClient(clientId);
        session.setCodexState({ busy: false, threadId, turnId: "" });
        session.finishConversationRun(threadId);
        throw error;
      }
    }),
  );

  /** 将 Codex 写操作串行化，避免多窗口在异步请求期间交叉修改会话。 */
  function codexMutation(
    handler: (req: Request, res: Response) => unknown | Promise<unknown>,
  ) {
    return route(async (req, res) => {
      // 变更路由会改变线程集合：先失效避免处理器读到变更前缓存，结束后再失效一次。
      invalidateCodexThreadsCache();
      if (!session.beginCodexMutation())
        return res
          .status(409)
          .json({
            ok: false,
            code: "CONVERSATION_BUSY",
            error: "Agent 正在运行或正在切换会话，请稍后重试",
            state: session.conversationStateSnapshot,
          });
      try {
        return await handler(req, res);
      } finally {
        session.endCodexMutation();
        invalidateCodexThreadsCache();
      }
    });
  }
  app.post(
    agentRoute("/codex/approval"),
    route(async (req, res) => {
      const decision = String(req.body?.decision || "");
      if (
        !["accept", "acceptForSession", "decline", "cancel"].includes(decision)
      )
        return res.status(400).json({ ok: false, error: "无效的审批决定" });
      const requestId = String(req.body?.requestId || "");
      const ok = requestId.startsWith("hermes-approval-")
        ? (await hermes?.resolveApproval(requestId, decision)) ?? false
        : requestId.startsWith("loop-approval-") && loop
          ? loop.resolveApproval(requestId, decision)
          : await resolveCodexApproval(requestId, decision);
      res
        .status(ok ? 200 : 409)
        .json({ ok, ...(ok ? {} : { error: "审批请求已失效" }) });
    }),
  );
  app.post(
    agentRoute("/codex/interrupt"),
    route(async (req, res) => {
      const requestedThreadId = String(req.body?.threadId || "");
      const ok = isLoopThread(requestedThreadId) && loop
        ? loop.interrupt(skillDraftRunning ? undefined : requestedThreadId)
        : useHermes()
          ? hermes!.interrupt(skillDraftRunning ? undefined : requestedThreadId)
          : await interruptCodexTurn(skillDraftRunning ? undefined : requestedThreadId);
      // Skill 草稿的停止不是生产 turn，不打标记；其余手动停止记录当前 turn，历史读取据此区分「已停止」与意外离线。
      if (ok && !skillDraftRunning) {
        const scope = session.codexEventScope;
        void recordUserInterrupt(ensureSiteWorkspace(config).workspacePath, requestedThreadId || scope.threadId, scope.turnId);
      }
      res
        .status(ok ? 200 : 409)
        .json({ ok, ...(ok ? {} : { error: "当前没有可停止的任务" }) });
    }),
  );
  app.post(agentRoute("/claude/turn"), (req, res) => {
    runClaudeTurn(String(req.body?.prompt || ""), emit);
    res.json({ ok: true });
  });
  app.use((_req, res) =>
    res.status(404).json({ ok: false, error: "not found" }),
  );
  app.use((error: Error, req: Request, res: Response, _next: NextFunction) => {
    logger.error("HTTP request failed", {
      method: req.method,
      path: req.path,
      error,
    });
    if (
      error instanceof SkillStoreError ||
      error instanceof CodexSkillLookupError
    )
      return void res
        .status(error.statusCode)
        .json({ ok: false, error: error.message });
    if (error instanceof ProductionReadRestartError) return void res.status(409).json({ ok: false, code: error.code, error: error.message, details: error.details, nextActions: error.nextActions });
    if (error instanceof ZodError) return void res.status(400).json({ ok: false, code: "INVALID_SCHEMA", diagnostics: error.issues.map(issue => ({ code: "INVALID_SCHEMA", path: issue.path.join("."), message: issue.message, severity: "error" })), nextAction: "按字段路径修正请求；无需读取完整 Schema" });
    res.status(500).json({ ok: false, error: error.message });
  });

  const recoverActiveThread = () => {
    const activeThreadId = initialWorkspace.activeThreadId || "";
    if (!activeThreadId || !session.beginCodexMutation()) return;
    void prepareExistingThread(activeThreadId)
      .catch(async (error) => {
        if (!isRecoverableThreadError(error))
          return failPreparedConversation(error, activeThreadId);
        session.beginConversation();
        setActiveThread("", { emptyThread: true, draftThread: true }, true);
        await prepareDraftThread("", "request");
      })
      .finally(() => session.endCodexMutation())
      .catch(() => undefined);
  };

  if (options.listen !== false)
    app.listen(port, "127.0.0.1", () => {
      console.log("Infinite Canvas Agent");
      checkVersions();
      console.log(`Local URL: ${config.url}`);
      console.log(`Connect token: ${config.token}`);
      console.log("Codex MCP is not installed by this command.");
      console.log(
        "Optional MCP add: codex mcp add infinite-canvas --url http://127.0.0.1:17370/mcp",
      );
      console.log(
        "Remove manually added MCP: codex mcp remove infinite-canvas",
      );
      if (logger.enabled) console.log(`Debug log: ${logger.filePath}`);
      logger.info("Canvas Agent started", {
        url: config.url,
        workspace: ensureSiteWorkspace(config).workspacePath,
        debugLog: logger.filePath,
      });
      recoverActiveThread();
    });
  else recoverActiveThread();
  return { app, config, session, skillStore, backend, comfyUi };
}

/** standalone 兼容入口；新架构由 Backend 持有唯一 HTTP listener。 */
export function startHttpServer() {
  return startStandaloneCompat();
}

/** 将异步 Express 路由异常交给统一错误处理中间件。 */
function route(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    void handler(req, res).catch(next);
}

/** 从 Express 路由参数中读取单个字符串。 */
function routeParam(value: string | string[]) {
  return Array.isArray(value) ? value[0] || "" : value;
}

function objectBody(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringQuery(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function generationLogBody(
  value: unknown,
  backend: ReturnType<typeof createBackendClient>,
) {
  const body =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    projectId: String(body.projectId || "").trim(),
    nodeId: stringQuery(body.nodeId),
    segmentId: stringQuery(body.segmentId),
    status: ["queued", "running", "success", "failed", "cancelled"].includes(
      String(body.status),
    )
      ? String(body.status)
      : "queued",
    platform: String(body.platform || "Generate"),
    workflow: stringQuery(body.workflow),
    model: stringQuery(body.model),
    taskMode: stringQuery(body.taskMode),
    prompt: typeof body.prompt === "string" ? body.prompt : "",
    references: await sanitizeLogMedia(body.references, backend),
    inputCounts: objectNumberMap(body.inputCounts),
    runtimeTaskId: stringQuery(body.runtimeTaskId),
    promptId: stringQuery(body.promptId),
    startedAt: String(body.startedAt || new Date().toISOString()),
    finishedAt: stringQuery(body.finishedAt),
    durationMs: Math.max(0, Number(body.durationMs || 0)),
    outputs: await sanitizeLogMedia(body.outputs, backend),
    error: stringQuery(body.error),
    params: objectRecord(body.params),
  };
}

async function generationLogPatch(
  value: unknown,
  backend: ReturnType<typeof createBackendClient>,
) {
  const body = await generationLogBody(
    {
      ...(value && typeof value === "object" ? value : {}),
      projectId: "x",
      platform: "x",
      startedAt: new Date().toISOString(),
    },
    backend,
  );
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const result: Record<string, unknown> = {};
  for (const key of [
    "nodeId",
    "segmentId",
    "status",
    "platform",
    "workflow",
    "model",
    "taskMode",
    "prompt",
    "runtimeTaskId",
    "promptId",
    "startedAt",
    "finishedAt",
    "durationMs",
    "error",
  ])
    if (key in source) result[key] = (body as any)[key];
  if ("references" in source) result.references = body.references;
  if ("inputCounts" in source) result.inputCounts = body.inputCounts;
  if ("outputs" in source) result.outputs = body.outputs;
  if ("params" in source) result.params = body.params;
  return result;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function objectNumberMap(value: unknown): Record<string, number> {
  return Object.fromEntries(
    Object.entries(objectRecord(value)).map(([key, item]) => [
      key,
      Number(item) || 0,
    ]),
  );
}
function dataUrlMimeType(dataUrl: string) {
  const match = String(dataUrl).match(/^data:([^;]+)/);
  return match?.[1] || "application/octet-stream";
}
async function sanitizeLogMedia(
  value: unknown,
  backend: ReturnType<typeof createBackendClient>,
): Promise<Array<Record<string, unknown>>> {
  if (!Array.isArray(value)) return [];
  return (
    await Promise.all(
      value.map(async (item) => {
        if (!item || typeof item !== "object") return null;
        const copy = { ...(item as Record<string, unknown>) };
        for (const key of ["dataUrl", "base64"])
          if (
            typeof copy[key] === "string" &&
            String(copy[key]).startsWith("data:")
          )
            delete copy[key];
        const url = typeof copy.url === "string" ? copy.url : "";
        const name = String(copy.name || "ref");
        // 将内嵌 dataURL 持久化到总后台 media store，避免日志里只保留 name 而丢失可访问地址
        if (url.startsWith("data:") && !copy.storageKey) {
          try {
            const uploaded = await backend.uploadMedia({
              name,
              dataUrl: url,
              mimeType: dataUrlMimeType(url),
            });
            copy.url = uploaded.url;
            copy.storageKey = uploaded.storageKey;
            copy.mimeType = uploaded.mimeType;
            copy.bytes = uploaded.bytes;
            copy.width = uploaded.width ?? undefined;
            copy.height = uploaded.height ?? undefined;
            copy.durationMs = uploaded.durationMs ?? undefined;
          } catch (error) {
            logger.warn(
              "[generation-logs] failed to persist dataURL reference",
              {
                name,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
        }
        return copy;
      }),
    )
  ).filter((item): item is Record<string, unknown> => Boolean(item));
}

function permissionMode(value: unknown): AgentPermissionMode {
  return value === "automatic" || value === "full" ? value : "request";
}

function reasoningEffort(value: unknown): CodexReasoningEffort | undefined {
  return value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max" ||
    value === "ultra"
    ? value
    : undefined;
}

function startupStatus(
  value: unknown,
): "starting" | "ready" | "failed" | "cancelled" {
  return value === "starting" || value === "ready" || value === "failed"
    ? value
    : "cancelled";
}

function mcpInventory(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const server = item as Record<string, unknown>;
    const name = String(server.name || "");
    return name
      ? [{ name, authStatus: String(server.authStatus || "") || undefined }]
      : [];
  });
}

/** 读取浏览器提交的 Skill 选择器；真实路径随后必须通过原生列表校验。 */
function skillSelector(value: unknown): CodexSkillSelector {
  const selector =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const name = typeof selector.name === "string" ? selector.name : "";
  const skillPath = typeof selector.path === "string" ? selector.path : "";
  if (!name || !skillPath)
    throw new CodexSkillLookupError("Skill 选择无效", 400);
  return { name, path: skillPath };
}

/** 使用当前操作系统的文件管理器定位本地文件。 */
function revealLocalFile(filePath: string, isDirectory: boolean) {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer.exe"
        : "xdg-open";
  const args =
    process.platform === "darwin"
      ? ["-R", filePath]
      : process.platform === "win32"
        ? [isDirectory ? filePath : `/select,${filePath}`]
        : [isDirectory ? filePath : path.dirname(filePath)];
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", reject);
  });
}

/** 结合服务配置解析当前请求 URL。 */
function requestUrl(req: Request, config: CanvasAgentConfig) {
  return new URL(req.originalUrl || req.url || "/", config.url);
}

/** 设置跨域响应头并记录通过 token 授权的来源。 */
function setCors(
  req: Request,
  res: Response,
  url: URL,
  config: CanvasAgentConfig,
) {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "content-type,x-canvas-agent-token",
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PATCH,DELETE,OPTIONS",
  );
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (
    !origin ||
    req.method === "OPTIONS" ||
    url.pathname === "/health" ||
    url.pathname === "/config"
  )
    return true;
  config.origins ||= [];
  if (validToken(req, url, config.token) && !config.origins.includes(origin)) {
    config.origins.push(origin);
    saveConfig(config);
  }
  res.setHeader("Vary", "Origin");
  return config.origins.includes(origin);
}

/** 校验请求查询参数或请求头中的连接 token。 */
function validToken(req: Request, url: URL, token: string) {
  const header = req.headers["x-canvas-agent-token"];
  return (
    url.searchParams.get("token") === token ||
    header === token ||
    (Array.isArray(header) && header.includes(token))
  );
}

/** 向 Agent 提示词追加本轮图片附件引用说明。 */
function withAttachmentContext(
  prompt: string,
  attachments: Array<{ id: string; name: string }>,
) {
  if (!attachments.length) return prompt;
  const list = attachments
    .map(
      (item, index) =>
        `${index + 1}. attachmentId=${item.id}, name=${JSON.stringify(item.name)}`,
    )
    .join("\n");
  return `${prompt}\n\n本轮可用图片附件（顺序与图片输入一致）：\n${list}\nMCP 只创建智能生成节点，不要尝试把附件转换成普通图片节点。`;
}

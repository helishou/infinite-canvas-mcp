import { ASSET_LIBRARY_PATH, ASSET_LIBRARY_BATCH_PATH, assetLibraryPath, assetLibraryItemPath, type AssetScope, type AssetWriteContext, type AssetWriteReceipt } from "../canvas/asset-library-api.js";
import { canvasOpsPath, canvasCommandBody } from "../canvas/collaboration-api.js";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { ProductionDiagnostic, ProductionNextAction } from "../drama/production-contract.js";

import type { RuntimeTask, RuntimeTaskEvent } from "./types.js";
import type {
  CanvasGenerationCommand,
  CanvasGenerationStartResult, CanvasGenerationBatchInput, CanvasGenerationBatchResult, H3ConfirmationInput, H3StopBinding, H3ReleasedBinding,
} from "../canvas/generation-contract.js";
import {
  CANVAS_GENERATION_PATH, CANVAS_GENERATION_BATCH_PATH, H3_EXECUTION_PREVIEW_PATH, canvasTaskListPath, canvasTaskReceiptPath, type CanvasTaskQuery,
  CANVAS_TASKS_PATH,
  canvasTaskActionPath,
  canvasTaskPath,
  h3ConfirmationPath,
} from "../canvas/generation-api.js";

export type BackendClientErrorKind =
  | "http"
  | "network"
  | "timeout"
  | "cancelled"
  | "invalid_response";

export type H3StatusQuery = { h3: true; scope?: { projectId: string; nodeId: string; segmentId: string } };

export class BackendClientError extends Error {
  readonly kind: BackendClientErrorKind;
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly code?: string;
  readonly taskId?: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly revision?: number;
  readonly conflictTargets?: string[];
  readonly committed?: boolean;
  readonly snapshotAvailable?: boolean;
  readonly diagnostics?: ProductionDiagnostic[];
  readonly nextActions?: ProductionNextAction[];
  /** 失败回执的结构化上下文（如未启用字段、可用场次目录）；原样透传给调用方。 */
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    details: {
      kind: BackendClientErrorKind;
      method: string;
      path: string;
      status?: number;
      code?: string;
      taskId?: string;
      expectedRevision?: number;
      actualRevision?: number;
      revision?: number;
      conflictTargets?: string[];
      committed?: boolean;
      snapshotAvailable?: boolean;
      diagnostics?: ProductionDiagnostic[];
      nextActions?: ProductionNextAction[];
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "BackendClientError";
    this.kind = details.kind;
    this.method = details.method;
    this.path = details.path;
    this.status = details.status;
    this.code = details.code;
    this.taskId = details.taskId;
    this.expectedRevision = details.expectedRevision;
    this.actualRevision = details.actualRevision;
    this.revision = details.revision;
    this.conflictTargets = details.conflictTargets;
    this.committed = details.committed;
    this.snapshotAvailable = details.snapshotAvailable;
    this.diagnostics = details.diagnostics;
    this.nextActions = details.nextActions;
    this.details = details.details;
  }
}

function errorPayload(value: unknown) {
  const body = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const nested = body.error && typeof body.error === "object" && !Array.isArray(body.error)
    ? body.error as Record<string, unknown>
    : {};
  const message = typeof nested.message === "string"
    ? nested.message
    : typeof body.error === "string"
      ? body.error
      : typeof body.message === "string"
        ? body.message
        : undefined;
  const code = typeof nested.code === "string"
    ? nested.code
    : typeof body.code === "string"
      ? body.code
      : undefined;
  return {
    message,
    code,
    taskId: typeof body.taskId === "string" ? body.taskId : undefined,
    expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
    actualRevision: typeof body.actualRevision === "number" ? body.actualRevision : typeof body.revision === "number" ? body.revision : undefined,
    revision: typeof body.revision === "number" ? body.revision : undefined,
    conflictTargets: Array.isArray(body.conflictTargets) ? body.conflictTargets.map(String) : undefined,
    committed: typeof body.committed === "boolean" ? body.committed : undefined,
    snapshotAvailable: typeof body.snapshotAvailable === "boolean" ? body.snapshotAvailable : undefined,
    diagnostics: Array.isArray(body.diagnostics) ? body.diagnostics as ProductionDiagnostic[] : undefined,
    nextActions: Array.isArray(body.nextActions) ? body.nextActions as ProductionNextAction[] : undefined,
    // 未识别的结构化上下文字段（details）只在确实是对象时透传，避免把字符串错误体当成上下文。
    details: Array.isArray(body.failures)
      ? { ...(body.details && typeof body.details === "object" && !Array.isArray(body.details) ? body.details : {}), failures: body.failures }
      : body.details && typeof body.details === "object" && !Array.isArray(body.details) ? body.details as Record<string, unknown> : undefined,
  };
}

function isTimeoutError(error: unknown) {
  return error instanceof DOMException
    ? error.name === "AbortError" || error.name === "TimeoutError"
    : error instanceof Error && /timeout|timed out|aborted/i.test(error.message);
}

/** 总后台 API 客户端（canvas-agent 作为调用方）。 */
export class BackendClient {
  backendUrl: string;
  backendToken: string;

  constructor(backendUrl: string, backendToken: string) {
    this.backendUrl = backendUrl.replace(/\/$/, "");
    this.backendToken = backendToken;
  }

  static async fromEnv(
    env: Record<string, string | undefined> = process.env,
  ): Promise<BackendClient> {
    const port = Number(env.INFINITE_CANVAS_BACKEND_PORT) || 17370;
    return new BackendClient(
      env.INFINITE_CANVAS_BACKEND_URL || `http://127.0.0.1:${port}`,
      env.INFINITE_CANVAS_BACKEND_TOKEN || "",
    );
  }

  /** 读请求 15s；写请求按耗时预算放宽，避免把仍在进行的写误报为超时。 */
  private timeoutFor(method: string, path: string): number {
    if (method === "GET") return 15_000;
    if (/\/final\/recompose$/.test(path)) return 330_000;
    if (/\/director-visual-inspection$/.test(path)) return 180_000;
    if (/\/production\/ops|\/compile|apply-compilation|scene-work/.test(path)) return 90_000;
    return 30_000;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.backendUrl}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.backendToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        // 写操作（制作稿 ops / 编译触发）在 3.7MB 源上要跑克隆、投影与哈希，实测 6–20s；
        // 15s 的读请求超时会把「后端仍在写」误报成失败。按读写分档，写档给足预算。
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutFor(method, path))])
          : AbortSignal.timeout(this.timeoutFor(method, path)),
      });
    } catch (error) {
      const kind = isTimeoutError(error) ? "timeout" : "network";
      throw new BackendClientError(
        signal?.aborted ? "MCP call cancelled" : kind === "timeout"
          ? `Backend ${method} ${path} timed out`
          : `Backend ${method} ${path} network request failed`,
        { kind: signal?.aborted ? "cancelled" : kind, method, path, ...(signal?.aborted ? { code: "MCP_CALL_CANCELLED" } : {}), cause: error },
      );
    }
    const data = (await res.json().catch(() => ({}))) as T;
    if (!res.ok) {
      const details = errorPayload(data);
      throw new BackendClientError(
        `Backend ${method} ${path} failed: HTTP ${res.status}${details.code ? ` ${details.code}` : ""}${details.message ? ` ${details.message}` : ""}`,
        {
          kind: "http",
          method,
          path,
          status: res.status,
          code: details.code,
          taskId: details.taskId,
          expectedRevision: details.expectedRevision,
          actualRevision: details.actualRevision,
          revision: details.revision,
          conflictTargets: details.conflictTargets,
          committed: details.committed,
          snapshotAvailable: details.snapshotAvailable,
          diagnostics: details.diagnostics,
          nextActions: details.nextActions,
          details: details.details,
        },
      );
    }
    return data;
  }

  get<T = unknown>(path: string, signal?: AbortSignal) {
    return this.request<T>("GET", path, undefined, signal);
  }
  post<T = unknown>(path: string, body?: unknown, signal?: AbortSignal) {
    return this.request<T>("POST", path, body, signal);
  }
  put<T = unknown>(path: string, body?: unknown, signal?: AbortSignal) {
    return this.request<T>("PUT", path, body, signal);
  }
  patch<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  delete<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("DELETE", path, body);
  }

  // ── Health ───────────────────────────────────────────────────────────

  async health(): Promise<{
    ok: boolean;
    protocolVersion?: number;
    node?: string;
    pid?: number;
  }> {
    try {
      const res = await fetch(`${this.backendUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { ok: false };
      return await res.json();
    } catch {
      return { ok: false };
    }
  }

  async getAiConfig(): Promise<Record<string, unknown>> {
    const data = await this.get<{
      ok: boolean;
      config?: Record<string, unknown> | null;
    }>("/settings/ai-config");
    return data.config && typeof data.config === "object" ? data.config : {};
  }

  // ── Canvas projects ──────────────────────────────────────────────────

  async listCanvasProjects(
    options: { episodeId?: string } = {},
  ): Promise<Record<string, unknown>[]> {
    // 后端列表默认只回摘要，这里需要 nodes 做定位，显式要全量。
    const params = new URLSearchParams({ full: "true" });
    if (options.episodeId) params.set("episodeId", options.episodeId);
    const qs = params.toString();
    const data = await this.get<{
      ok: boolean;
      projects?: Record<string, unknown>[];
    }>(`/canvas/projects${qs ? `?${qs}` : ""}`);
    return Array.isArray(data.projects) ? data.projects : [];
  }

  async getCanvasProject(projectId: string): Promise<Record<string, unknown>> {
    const path = `/canvas/projects/${encodeURIComponent(projectId)}`;
    const data = await this.get<{ ok: boolean; project?: Record<string, unknown> }>(path);
    if (!data.project)
      throw new BackendClientError(`Backend ${path} returned no project`, {
        kind: "invalid_response",
        method: "GET",
        path,
        code: "BACKEND_INVALID_RESPONSE",
      });
    return data.project;
  }

  async getCanvasProjectNodes(projectId: string, nodeIds: string[] | null): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ view: nodeIds === null ? "selection" : "nodes", ...(nodeIds === null ? {} : { nodeIds: JSON.stringify(nodeIds) }) });
    const path = `/canvas/projects/${encodeURIComponent(projectId)}?${params}`;
    const data = await this.get<{ ok: boolean; project?: Record<string, unknown> }>(path);
    if (!data.project) throw new BackendClientError(`Backend ${path} returned no project`, { kind: "invalid_response", method: "GET", path, code: "BACKEND_INVALID_RESPONSE" });
    return data.project;
  }

  async getCanvasH3Context(projectId: string, nodeId: string, segmentId?: string, signal?: AbortSignal, dependencies?: { sourceNodeIds?: string[]; assetIds?: string[]; segmentIds?: string[]; savedOnly?: boolean }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ nodeId, ...(segmentId ? { segmentId } : {}), ...(dependencies?.sourceNodeIds?.length ? { sourceNodeIds: JSON.stringify(dependencies.sourceNodeIds) } : {}), ...(dependencies?.assetIds?.length ? { assetIds: JSON.stringify(dependencies.assetIds) } : {}) });
    if (dependencies?.savedOnly) params.set("savedOnly", "true");
    if (dependencies?.segmentIds) params.set("segmentIds", JSON.stringify(dependencies.segmentIds));
    const path = `/canvas/projects/${encodeURIComponent(projectId)}/h3-context?${params}`;
    const data = await this.get<{ ok: boolean; project?: Record<string, unknown> }>(path, signal);
    if (!data.project) throw new BackendClientError(`Backend ${path} returned no project`, { kind: "invalid_response", method: "GET", path, code: "BACKEND_INVALID_RESPONSE" });
    return data.project;
  }

  async getCanvasH3NodeSummary(projectId: string, nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ nodeId });
    const path = `/canvas/projects/${encodeURIComponent(projectId)}/h3-node-summary?${params}`;
    const data = await this.get<{ ok: boolean; project?: Record<string, unknown> }>(path, signal);
    if (!data.project) throw new BackendClientError(`Backend ${path} returned no project`, { kind: "invalid_response", method: "GET", path, code: "BACKEND_INVALID_RESPONSE" });
    return data.project;
  }

  async getDramaProject(dramaId: string, view: "summary" | "full" = "full") {
    const data = await this.get<{ ok: boolean; drama: Record<string, unknown> }>(`/drama/projects/${encodeURIComponent(dramaId)}?view=${view}`);
    return data.drama;
  }

  async listDramaEpisodes(dramaId: string) {
    const data = await this.get<{
      ok: boolean;
      dramaId: string;
      episodes?: Record<string, unknown>[];
    }>(`/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
    return Array.isArray(data.episodes) ? data.episodes : [];
  }

  async searchDramaEpisodes(keyword: string, page = 1, pageSize = 20, dramaId?: string) {
    const params = new URLSearchParams({ keyword, page: String(page), pageSize: String(pageSize) });
    if (dramaId) params.set("dramaId", dramaId);
    return this.get<{
      ok: boolean; keyword: string; page: number; pageSize: number; hasMore: boolean;
      matches: Array<{
        dramaId: string; dramaName: string; episodeId: string | null; episodeNumber: number | null;
        episodeTitle: string | null; canvasId: string | null; matchedBy: "drama-name" | "episode-title" | "drama-tag" | "outline-text";
      }>;
    }>(`/drama/projects/search?${params}`);
  }

  async listDramaEpisodeSummaries(dramaId: string, page: number, pageSize: number) {
    return this.get<{
      ok: boolean; dramaId: string; total: number; page: number; pageSize: number;
      episodes?: Array<Record<string, unknown>>;
    }>(`/drama/projects/${encodeURIComponent(dramaId)}/episodes?view=summary&page=${page}&pageSize=${pageSize}`);
  }

  async getDramaEpisode(episodeId: string, view?: "summary" | "full", canvasView?: "ref" | "full") {
    const params = new URLSearchParams();
    if (view) params.set("view", view);
    if (view === "full" && canvasView) params.set("canvasView", canvasView);
    const query = params.size ? `?${params}` : "";
    return this.get<{
      ok: boolean;
      episode?: Record<string, unknown>;
      canvas?: Record<string, unknown> | null;
      nextAction?: Record<string, unknown>;
    }>(`/drama/episodes/${encodeURIComponent(episodeId)}${query}`);
  }

  async getAssetSpec(assetId: string) {
    return this.get<Record<string, unknown>>(`/assets/${encodeURIComponent(assetId)}/spec`);
  }

  async updateAssetSpec(assetId: string, patch: Record<string, unknown>) {
    return this.patch<Record<string, unknown>>(`/assets/${encodeURIComponent(assetId)}/spec`, patch);
  }

  async listDramaAssetSpecs(dramaId: string) {
    return this.get<Record<string, unknown>>(`/drama/${encodeURIComponent(dramaId)}/asset-specs`);
  }

  async getDramaStage(dramaId: string) {
    return this.get<Record<string, unknown>>(`/drama/${encodeURIComponent(dramaId)}/stage`);
  }

  async getDramaStageByCanvas(canvasId: string) {
    return this.get<Record<string, unknown>>(`/drama/by-canvas/${encodeURIComponent(canvasId)}/stage`);
  }

  async getDramaPlanning(dramaId: string, includeSourceScript = false) {
    const query = includeSourceScript ? "?include=sourceScript" : "";
    return this.get<Record<string, unknown>>(`/drama/${encodeURIComponent(dramaId)}/planning${query}`);
  }

  async updateDramaPlanning(dramaId: string, patch: Record<string, unknown>) {
    return this.patch<Record<string, unknown>>(`/drama/${encodeURIComponent(dramaId)}/planning`, patch);
  }

  async createDramaEpisode(dramaId: string, input: Record<string, unknown>) {
    return this.post<{ ok: boolean; episode?: Record<string, unknown> }>(
      `/drama/projects/${encodeURIComponent(dramaId)}/episodes`,
      input,
    );
  }

  async updateDramaEpisode(episodeId: string, patch: Record<string, unknown>) {
    return this.patch<{
      ok: boolean;
      episode?: Record<string, unknown>;
      canvas?: Record<string, unknown> | null;
    }>(`/drama/episodes/${encodeURIComponent(episodeId)}`, patch);
  }

  async deleteDramaEpisode(episodeId: string) {
    return this.delete<{ ok: boolean; deleted?: number }>(
      `/drama/episodes/${encodeURIComponent(episodeId)}`,
    );
  }

  async applyCanvasOperations(
    projectId: string,
    operations: Record<string, unknown>[],
    expectedRevision?: number,
    operationId = crypto.randomUUID(),
    mcpCommand?: { tool: string; targetId: string; request: unknown },
    signal?: AbortSignal,
  ) {
    const data = await this.post<{
      ok: boolean;
      project?: Record<string, unknown>;
      revision?: number;
      operationResults?: unknown[];
    }>(canvasOpsPath(projectId), canvasCommandBody({
      expectedRevision,
      operations,
      operationId,
      source: {
        clientId: `agent:${process.pid}`,
        kind: "agent",
        label: "Canvas Agent",
      },
      ...(mcpCommand ? { mcpCommand } : {}),
    }), signal);
    if (!data.project)
      throw new Error(`Backend canvas ops returned no project: ${projectId}`);
    return {
      project: data.project,
      revision: Number(data.revision ?? data.project.revision ?? 0),
      operationResults: data.operationResults || [],
    };
  }

  async prepareMcpCommand(input: { operationId: string; tool: string; targetId: string; projectId?: string; request: unknown; payload: Record<string, unknown>; receipt: Record<string, unknown> }, signal?: AbortSignal) {
    const data = await this.post<{ ok: boolean; command: Record<string, unknown> }>(`/mcp/commands/${encodeURIComponent(input.operationId)}/prepare`, input, signal);
    if (!data.command) throw new Error("Backend did not return the frozen MCP command");
    return data.command;
  }

  getMcpCommandReceipt(operationId: string, signal?: AbortSignal) {
    return this.get<{ ok: boolean; command: Record<string, unknown> | null }>(`/mcp/commands/${encodeURIComponent(operationId)}`, signal);
  }

  checkMcpCommandReceipt(operationId: string, identity: { tool: string; targetId: string; projectId?: string; request: unknown }, signal?: AbortSignal) {
    return this.post<{ ok: boolean; command: Record<string, unknown> | null }>(`/mcp/commands/${encodeURIComponent(operationId)}/check`, identity, signal);
  }

  async commitMcpAssetCommand(input: { operationId: string; tool: string; request: unknown; assets: Array<Record<string, unknown>> }) {
    return this.post<Record<string, unknown>>(ASSET_LIBRARY_BATCH_PATH, input);
  }

  async diagnoseCanvasProject(projectId: string) {
    return this.get<{
      ok: boolean;
      projectId: string;
      revision: number;
      issues: unknown[];
    }>(`/canvas/projects/${encodeURIComponent(projectId)}/diagnostics`);
  }

  /**
   * h3-run 一律按「作者已手工保存输入」提交：后端在 Agent 持有本集创作权时要求显式纯执行
   * （native-generation.ts 的 EXECUTION_ONLY_MODE_REQUIRED），网页端在 startCanvasGeneration
   * 里补同一字段，这里补齐 MCP 侧，两个入口共用一条命令。
   */
  private manualH3Run<T extends CanvasGenerationCommand>(command: T): T {
    return command.operation === "h3-run" ? { ...command, manualSavedInput: true } : command;
  }

  async canvasRunGeneration(input: CanvasGenerationCommand) {
    const data = await this.post<{ ok: boolean } & CanvasGenerationStartResult>(
      CANVAS_GENERATION_PATH,
      this.manualH3Run(input),
    );
    if (!data.task && !data.taskId)
      throw new BackendClientError(
        "Backend canvas generation returned no task",
        {
          kind: "invalid_response",
          method: "POST",
          path: CANVAS_GENERATION_PATH,
          code: "BACKEND_INVALID_RESPONSE",
        },
      );
    return data;
  }

  async canvasRunGenerationBatch(input: CanvasGenerationBatchInput, signal?: AbortSignal) {
    try {
      const command = input.command ? { ...input, command: this.manualH3Run(input.command) } : input;
      return await this.post<CanvasGenerationBatchResult>(CANVAS_GENERATION_BATCH_PATH, command, signal);
    } catch (error) {
      if (error instanceof BackendClientError && error.status === 400 && Array.isArray(error.details?.failures)) {
        return { ok: false, tasks: [], failures: error.details.failures as CanvasGenerationBatchResult["failures"] };
      }
      throw error;
    }
  }

  async previewH3Generation(input: CanvasGenerationCommand) {
    return this.post<import('../canvas/generation-contract.js').H3ExecutionPreview>(H3_EXECUTION_PREVIEW_PATH, this.manualH3Run(input));
  }

  // ── Assets ───────────────────────────────────────────────────────────

  async listAssets(options: AssetScope = {}) {
    const data = await this.get<{
      ok: boolean;
      assets?: unknown[];
      folders?: unknown[];
    }>(assetLibraryPath(options));
    return { assets: data.assets || [], folders: data.folders || [] };
  }

  patchAsset(id: string, patch: Record<string, unknown>, context: AssetWriteContext) {
    return this.patch<AssetWriteReceipt>(assetLibraryItemPath(id), { ...patch, ...context });
  }

  async upsertAsset(asset: Record<string, unknown>) {
    const data = await this.post<{ asset?: Record<string, unknown> }>(
      ASSET_LIBRARY_PATH,
      asset,
    );
    return data.asset || asset;
  }

  async replaceAssets(assets: unknown[], folders: unknown[]) {
    return this.put<{ ok: boolean }>(ASSET_LIBRARY_PATH, { assets, folders });
  }

  /** 本地图像计算：只传媒体库 storageKey，由 Backend 读字节并计算。 */
  async imageOps(input: Record<string, unknown>, signal?: AbortSignal) {
    return this.post<Record<string, unknown>>("/canvas/image-ops", input, signal);
  }

  async listPluginDeclarations() {
    const data = await this.get<{ ok: boolean; declarations?: unknown[] }>(
      "/plugins/mcp",
    );
    return data.declarations || [];
  }

  async replacePluginDeclarations(declarations: unknown[]) {
    const data = await this.put<{ ok: boolean; declarations?: unknown[] }>(
      "/plugins/mcp",
      { declarations },
    );
    return data.declarations || [];
  }

  // ── Media ────────────────────────────────────────────────────────────

  async uploadMedia(options: {
    name: string;
    dataUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    durationMs?: number;
  }): Promise<{
    storageKey: string;
    url: string;
    mimeType: string;
    bytes: number;
    width: number | null;
    height: number | null;
    durationMs: number | null;
  }> {
    const data = await this.post<{
      ok: boolean;
      media: {
        storageKey: string;
        url: string;
        mimeType: string;
        bytes: number;
        width: number | null;
        height: number | null;
        durationMs: number | null;
      };
    }>("/media/upload", options);
    return data.media;
  }

  // ── Generation logs ──────────────────────────────────────────────────

  async listGenerationLogs(
    options: {
      projectId?: string;
      nodeId?: string;
      segmentId?: string;
      runtimeTaskId?: string;
      platform?: string;
      model?: string;
      status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
    } = {},
  ) {
    const params = new URLSearchParams();
    if (options.projectId) params.set("projectId", options.projectId);
    if (options.nodeId) params.set("nodeId", options.nodeId);
    if (options.segmentId) params.set("segmentId", options.segmentId);
    if (options.runtimeTaskId)
      params.set("runtimeTaskId", options.runtimeTaskId);
    if (options.platform) params.set("platform", options.platform);
    if (options.model) params.set("model", options.model);
    if (options.status) params.set("status", options.status);
    if (options.from) params.set("from", options.from);
    if (options.to) params.set("to", options.to);
    if (options.limit) params.set("limit", String(options.limit));
    if (options.offset) params.set("offset", String(options.offset));
    const qs = params.toString();
    const data = await this.get<{ ok: boolean; logs?: unknown[] }>(
      `/generation-logs${qs ? `?${qs}` : ""}`,
    );
    return data.logs || [];
  }

  async createGenerationLog(input: Record<string, unknown>) {
    const data = await this.post<{ ok: boolean; log?: unknown }>(
      "/generation-logs",
      input,
    );
    return data.log;
  }

  async updateGenerationLog(id: string, patch: Record<string, unknown>) {
    const data = await this.patch<{ ok: boolean; log?: unknown }>(
      `/generation-logs/${encodeURIComponent(id)}`,
      patch,
    );
    return data.log;
  }

  async deleteGenerationLogs(options: {
    id?: string;
    projectId?: string;
    nodeId?: string;
  }) {
    const data = await this.delete<{ ok: boolean; deleted?: number }>(
      `/generation-logs`,
      options,
    );
    return data.deleted || 0;
  }

  // ── H3 节点历史运行产物（按需取，替代老的 metadata.materials 字段）──
  async getH3NodeMaterials(
    projectId: string,
    nodeId: string,
    limit?: number,
    segmentId?: string,
  ): Promise<unknown[]> {
    const qs = new URLSearchParams();
    if (limit) qs.set("limit", String(limit));
    if (segmentId) qs.set("segmentId", segmentId);
    const tail = qs.toString();
    const data = await this.get<{ ok: boolean; materials?: unknown[] }>(
      `/canvas/projects/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(nodeId)}/materials${tail ? `?${tail}` : ""}`,
    );
    return data.materials || [];
  }

  // ── Tasks ────────────────────────────────────────────────────────────

  async getTask(
    id: string, view: "full" | "receipt" = "full",
  ): Promise<{ task: RuntimeTask; events: RuntimeTaskEvent[] }> {
    const data = await this.get<{
      ok: boolean;
      task?: RuntimeTask;
      events?: RuntimeTaskEvent[];
    }>(view === "receipt" ? canvasTaskReceiptPath(id) : canvasTaskPath(id));
    if (!data.task)
      throw new BackendClientError(
        `Backend ${canvasTaskPath(id)} returned no task`,
        {
          kind: "invalid_response",
          method: "GET",
          path: canvasTaskPath(id),
          code: "BACKEND_INVALID_RESPONSE",
        },
      );
    return { task: data.task, events: data.events || [] };
  }

  async *streamEvents(signal?: AbortSignal, cursor?: string): AsyncGenerator<Record<string, unknown>> {
    const path = `/events${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
    let response: Response;
    try {
      response = await fetch(`${this.backendUrl}${path}`, {
        headers: { accept: "text/event-stream", authorization: `Bearer ${this.backendToken}` },
        signal,
        redirect: "error",
      });
    } catch (error) {
      throw new BackendClientError(`Backend GET /events failed`, {
        kind: isTimeoutError(error) ? "timeout" : "network",
        method: "GET",
        path: "/events",
        cause: error,
      });
    }
    if (!response.ok || !response.body)
      throw new BackendClientError(`Backend GET /events failed: HTTP ${response.status}`, {
        kind: "http",
        method: "GET",
        path: "/events",
        status: response.status,
        code: response.status === 401 || response.status === 403 ? "AUTH_REQUIRED" : undefined,
      });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const parseBlock = (block: string) => {
      const eventType = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
      const eventId = block.split("\n").find((line) => line.startsWith("id:"))?.slice(3).trim();
      const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data) return undefined;
      try {
        const parsed = JSON.parse(data);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
        return { ...parsed as Record<string, unknown>, ...(eventType && !("type" in parsed) ? { type: eventType } : {}), ...(eventId && !("id" in parsed) ? { id: eventId } : {}) };
      } catch {
        return undefined;
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const event = parseBlock(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          if (event) yield event;
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      const trailing = parseBlock(buffer);
      if (trailing) yield trailing;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async listTasks(
    options: CanvasTaskQuery = {},
    signal?: AbortSignal,
  ) {
    const data = await this.get<{ tasks?: RuntimeTask[] }>(
      canvasTaskListPath(options),
      signal,
    );
    return data.tasks || [];
  }

  async createTask(
    kind: string,
    input: Record<string, unknown> = {},
    params: Record<string, unknown> = {},
  ) {
    const data = await this.post<{ ok: boolean; task?: unknown }>(
      CANVAS_TASKS_PATH,
      { kind, input, params },
    );
    return data.task;
  }

  async updateTask(id: string, patch: Record<string, unknown>) {
    const data = await this.patch<{ ok: boolean; task?: unknown }>(
      canvasTaskPath(id),
      patch,
    );
    return data.task;
  }

  async stopTask(id: string, binding?: H3StopBinding) {
    return this.post<{ ok: boolean; task?: RuntimeTask; releasedBinding?: H3ReleasedBinding }>(canvasTaskActionPath(id, "cancel"), binding ? { binding } : undefined);
  }

  async cancelTask(id: string, binding?: H3StopBinding): Promise<RuntimeTask> {
    const data = await this.stopTask(id, binding);
    if (!data.task)
      throw new Error(`backend task cancel returned no task: ${id}`);
    return data.task;
  }

  async reclaimTask(id: string): Promise<RuntimeTask> {
    const data = await this.post<{ ok: boolean; task?: RuntimeTask }>(
      canvasTaskActionPath(id, "reclaim"),
    );
    if (!data.task)
      throw new Error(`backend task reclaim returned no task: ${id}`);
    return data.task;
  }

  async retryTask(id: string): Promise<RuntimeTask> {
    const data = await this.post<{ ok: boolean; task?: RuntimeTask }>(
      canvasTaskActionPath(id, "retry"),
    );
    if (!data.task)
      throw new Error(`backend task retry returned no task: ${id}`);
    return data.task;
  }

  async resolveH3Confirmation(id: string, request: H3ConfirmationInput): Promise<RuntimeTask> {
    const data = await this.post<{ ok: boolean; task?: RuntimeTask }>(h3ConfirmationPath(id), request);
    if (!data.task) throw new Error(`backend H3 confirmation returned no task: ${id}`);
    return data.task;
  }

  // ── runtime media（H3 ref 落地，总后台 media store 权威） ─────────────

  /**
   * 落地一个 runtime media。
   * 传 `storageKey` 时直接复用总后台 media store 里已有的媒体（零拷贝，不回传 base64）；
   * 否则走 dataUrl 上传。storageKey 可能带 URL 编码（如 `image%3A<uuid>`），
   * 总后台会自行 decodeURIComponent，这里原样透传即可。
   */
  async runtimeMediaStore(
    name: string,
    dataUrl: string,
    storageKey?: string,
  ): Promise<{
    id: string;
    path: string;
    name: string;
    mimeType: string;
    bytes: number;
    url: string;
  }> {
    const payload = storageKey ? { name, storageKey } : { name, dataUrl };
    const data = await this.post<{
      ok: boolean;
      media: {
        id: string;
        path: string;
        name: string;
        mimeType: string;
        bytes: number;
        url: string;
      };
    }>("/runtime/media", payload);
    return data.media;
  }

  async runtimeMediaRead(name: string): Promise<ArrayBuffer> {
    const res = await fetch(
      `${this.backendUrl}/runtime/media-file?name=${encodeURIComponent(name)}&token=${encodeURIComponent(this.backendToken)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!res.ok)
      throw new Error(`Backend runtime media-file failed: HTTP ${res.status}`);
    return res.arrayBuffer();
  }

  async runtimeMediaPath(ref: string): Promise<string> {
    if (path.isAbsolute(ref)) return ref;
    const url = new URL(ref, this.backendUrl);
    if (!url.pathname.startsWith("/media/")) return ref;
    const storageKey = decodeURIComponent(url.pathname.slice("/media/".length));
    // 直接用 storageKey 复用总后台已有媒体：不再整段下载再 base64 回传（H3 串 clip 时极易撑爆请求体 → 413）
    return (
      await this.runtimeMediaStore(
        `h3-motion-context-${storageKey}`,
        "",
        storageKey,
      )
    ).path;
  }

  // ── ComfyUI Bridge（总后台权威 /comfy/*） ─────────────────────────────

  async comfyStatus(query?: H3StatusQuery): Promise<Record<string, unknown>> {
    const search = query ? `?${new URLSearchParams({ h3: "1", ...query.scope })}` : "";
    const data = await this.get<{
      ok: boolean;
      connected?: boolean;
      url?: string;
      error?: string | null;
      [k: string]: unknown;
    }>(`/comfy/status${search}`);
    return data as Record<string, unknown>;
  }

  async comfyModels(
    signal?: AbortSignal,
  ): Promise<{
    models: string[];
    loras: string[];
    textEncoders: string[];
    videoVaes: string[];
    audioVaes: string[];
    latentUpscaleModels: string[];
    nanfeng?: Record<string, unknown[]>;
    refreshedAt: string;
    error?: string;
  }> {
    const data = await this.get<{
      ok: boolean;
      data?: {
        models: string[];
        loras: string[];
        textEncoders: string[];
        videoVaes: string[];
        audioVaes: string[];
        latentUpscaleModels?: string[];
        nanfeng?: Record<string, unknown[]>;
        refreshedAt: string;
        error?: string;
      };
    }>("/comfy/models", signal);
    if (!data.data) throw new Error("backend comfy models missing data");
    return {
      ...data.data,
      latentUpscaleModels: data.data.latentUpscaleModels || [],
    };
  }

  async comfyRun(
    preset: string,
    input: Record<string, unknown>,
    params: Record<string, unknown>,
    baseUrl?: string,
    clientTaskId?: string,
  ) {
    const data = await this.post<{ ok: boolean; task?: RuntimeTask }>(
      "/comfy/tasks",
      {
        preset,
        input,
        params,
        ...(baseUrl ? { comfyUrl: baseUrl } : {}),
        ...(clientTaskId ? { clientTaskId } : {}),
      },
    );
    if (!data.task)
      throw new BackendClientError(
        "Backend ComfyUI run returned no task",
        {
          kind: "invalid_response",
          method: "POST",
          path: "/comfy/run",
          code: "BACKEND_INVALID_RESPONSE",
        },
      );
    return data.task;
  }

  async comfyGetTask(
    id: string,
    after = 0,
    view: "summary" | "full" = "full",
  ): Promise<{ task: RuntimeTask; events: RuntimeTaskEvent[] }> {
    const data = await this.get<{
      ok: boolean;
      task?: RuntimeTask;
      events?: RuntimeTaskEvent[];
    }>(
      `/comfy/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ ...(after ? { after: String(after) } : {}), view })}`,
    );
    if (!data.task)
      throw new BackendClientError(
        `Backend /comfy/tasks/${id} returned no task`,
        {
          kind: "invalid_response",
          method: "GET",
          path: `/comfy/tasks/${encodeURIComponent(id)}`,
          code: "BACKEND_INVALID_RESPONSE",
        },
      );
    return { task: data.task, events: data.events || [] };
  }

  async comfyCancel(id: string): Promise<RuntimeTask> {
    const data = await this.post<{ ok: boolean; task?: RuntimeTask }>(
      `/comfy/tasks/${encodeURIComponent(id)}/cancel`,
    );
    if (!data.task) throw new Error("backend comfy cancel missing task");
    return data.task;
  }

  async comfyConfig(): Promise<{ url: string }> {
    const data = await this.get<{ ok: boolean; url: string }>("/comfy/config");
    return { url: data.url };
  }

  async comfyPresets() {
    const data = await this.get<{ data?: unknown[] }>("/comfy/presets");
    return data.data || [];
  }

  async comfySetConfig(url: string): Promise<{ url: string }> {
    const data = await this.put<{ ok: boolean; url: string }>("/comfy/config", {
      url,
    });
    return { url: data.url };
  }

  async getH3Defaults(): Promise<Record<string, unknown>> {
    const data = await this.get<{ defaults?: Record<string, unknown> | null }>(
      "/plugins/minimax-h3/defaults",
    );
    return data.defaults && typeof data.defaults === "object"
      ? data.defaults
      : {};
  }

  async setH3Defaults(
    settings: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const data = await this.put<{ defaults?: Record<string, unknown> }>(
      "/plugins/minimax-h3/defaults",
      settings,
    );
    return data.defaults || settings;
  }

  async resetH3Defaults(): Promise<void> {
    await this.delete("/plugins/minimax-h3/defaults");
  }
}

/** 默认总后台地址常量（供 config 使用）。 */
export const DEFAULT_BACKEND_URL = `http://127.0.0.1:${Number(process.env.INFINITE_CANVAS_BACKEND_PORT) || 17370}`;
export const DEFAULT_BACKEND_PORT = 17370;

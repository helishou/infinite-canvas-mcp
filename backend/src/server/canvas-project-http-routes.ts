import crypto from "node:crypto";
import { summarizeCanvasState, validateCanvasStateInput, type StateInput } from "@basketikun/canvas-agent/state-summary";
import { ensureProductionCanvas, productionCanvasContext } from "../drama/production-canvas.js";
import { withDerivedStoryboardTracks } from "../drama/storyboard-track.js";
import type { CanvasFolder, CanvasProject } from "../db.js";
import type { createLogger } from "../logger.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus, CanvasEventSource } from "../events.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import type { CanvasRealtimeHub } from "../canvas/realtime-hub.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { confirmSelectedH3Output, SelectedOutputConfirmError } from "../canvas/h3-output-confirm.js";
import { diagnoseH3Clips } from "../canvas/h3-diagnose.js";
import { syncCharacterAssetsForProject } from "../canvas/character-asset-on-open.js";
import { MAX_TOOL_OUTPUT_BYTES } from "../mcp-payload-limit.js";
import { registerVideoShotDetectionRoute } from "./video-shot-detection.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";

export function registerCanvasProjectHttpRoutes(app: Express, { db, stores, events, getSelectionRealtime, logger }: {
  db: BackendDatabase;
  stores: Stores;
  events: BackendEventBus;
  getSelectionRealtime: () => Pick<CanvasRealtimeHub, "participants"> | undefined;
  logger: ReturnType<typeof createLogger>;
}) {
  // ── Canvas projects ──────────────────────────────────────────────────
  registerVideoShotDetectionRoute(app, stores);
  app.post("/canvas/projects/:id/selected-output/confirm", (req, res) => {
    try {
      res.json(confirmSelectedH3Output(db, stores, req.params.id, req.body));
    } catch (error) {
      if (error instanceof SelectedOutputConfirmError) {
        return void res.status(error.status).json({ ok: false, code: error.code, error: error.message, ...error.details });
      }
      logger.warn("确认已选视频失败", { projectId: req.params.id, error: error instanceof Error ? error.message : String(error) });
      res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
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
        // 只合并浏览器 presence 和持久选区，不把请求中的 nodeIds 当成已选节点。
        const peers = getSelectionRealtime()?.participants(req.params.id) ?? [];
        const realtimeIds = peers.flatMap(peer => Array.isArray(peer.selectedNodeIds) ? peer.selectedNodeIds : []);
        project = db.getCanvasProjectNodeSnapshot(req.params.id, realtimeIds, true, { includeConnections });
      } else {
        project = db.getCanvasProjectNodeSnapshot(req.params.id, nodeIds, false, { includeConnections });
      }
      if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
      // nodeIds 保持请求的原样：summarizeCanvasState 用 wanted−found 计算 missingNodeIds，
      // 不能覆盖成实际取到的节点，否则不存在的 id 被静默抹掉（selection 视图则用合并后的有效选区）。
      input.nodeIds = req.query.view === "selection"
        ? (project.nodes as Array<{ id: string }>).map(node => String(node.id))
        : nodeIds;
      // REST 的连线开关不改变节点正文；MCP 需要裁剪时会显式请求 trim。
      return void res.json({ ok: true, project: projection !== undefined || connections !== undefined
        ? summarizeCanvasState(project, { projection: "full", ...input }) : project });
    }
    if (req.query.view === "mcp-graph") {
      const offset = Number(req.query.nodeOffset ?? 0), limit = Number(req.query.nodeLimit ?? 100);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0)
        return void res.status(400).json({ ok: false, error: "nodeOffset / nodeLimit 无效" });
      const source = db.getCanvasGraphPage(req.params.id, offset, limit);
      if (!source) return void res.status(404).json({ ok: false, error: "画布不存在" });
      const start = Math.min(offset, Number(source.nodeCount));
      const page = summarizeCanvasState(source, { view: "graph", nodeOffset: start, nodeLimit: limit }, MAX_TOOL_OUTPUT_BYTES, start);
      return void res.json({ ok: true, project: { ...page, readView: "mcp-graph" } });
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
    if ((req.query.view === "mcp-next" || req.query.view === "selected-outputs") && req.query.summary !== "true") {
      const scope = typeof req.query.nodeId === "string" ? req.query.nodeId : "";
      const selectedOutputs = new H3RunPlanner(stores).selectedOutputStates(project, scope);
      if (req.query.view === "selected-outputs") return void res.json({ ok: true, projectId: project.id, revision: project.revision, selectedOutputs });
      return void res.json({ ok: true, project, selectedOutputs });
    }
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
    const project = nodeId
      ? db.getCanvasProjectNodeSnapshot(req.params.id, [nodeId], false, { includeConnections: false })
      : db.getCanvasProject(req.params.id);
    if (!project) return void res.status(404).json({ ok: false, error: "画布不存在" });
    const derived = withDerivedStoryboardTracks(db, req.params.id, project);
    const tracks: Record<string, unknown> = {};
    for (const node of (derived.project?.nodes as Array<Record<string, any>> || [])) {
      for (const segment of (node.metadata?.segments as Array<Record<string, any>> || [])) {
        if (!derived.changed.includes(String(segment.id || ""))) continue;
        if (!nodeId && Object.hasOwn(tracks, String(segment.id))) {
          return void res.status(409).json({ ok: false, code: "AMBIGUOUS_SEGMENT_ID", error: "多个节点含同名 Clip，请指定 nodeId 读取分镜轨" });
        }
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
    if (db.getCanvasProjectRevision(req.params.id) === null)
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
      const response = req.query.response === "delta" ? "delta" : "full";
      const result = db.applyCanvasProjectOperations(
        req.params.id,
        expectedRevision,
        operations,
        {
          operationId,
          source,
          strictRevision: req.body?.strictRevision === true,
          ...(req.body?.baseRevision !== undefined
            ? { baseRevision: Number(req.body.baseRevision) }
            : {}),
          ...(req.body?.mcpCommand && typeof req.body.mcpCommand === "object"
            ? { mcpCommand: req.body.mcpCommand as { tool: string; targetId: string; request: unknown } }
            : {}),
        },
        response,
      );
      res.json({
        ok: true,
        projectId: result.project.id,
        revision: result.revision,
        operationId,
        duplicated: result.duplicated,
        operationResults: result.operationResults,
        operations: result.operations,
        ...(response === "delta"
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
    if (db.getCanvasProjectRevision(projectId) === null)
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

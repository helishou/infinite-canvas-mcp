import type { BackendEventBus } from "../events.js";
import type { GenerationLog, GenerationLogStatus } from "../db.js";
import type { GenerationLogInput, LogDeleteScope, Stores } from "../stores/types.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";
import { findVerifiedInheritedClipCandidate } from "../drama/clip-inheritance.js";
import { segmentExecutionTargets } from "../drama/segment-execution.js";

export function registerGenerationLogHttpRoutes(app: Express, { db, stores, events }: {
  db: BackendDatabase;
  events: BackendEventBus;
  stores: Pick<Stores, "logs">;
}) {
  // A history page can be truncated. Only a missing receipt permits the separate
  // canvas-only restore; a foreign/failed receipt is never treated as missing.
  app.get("/generation-logs/:id/selection-receipt", (req, res) => {
    const log = db.getGenerationLog(req.params.id);
    if (!log) return void res.json({ ok: true, exists: false });
    const { projectId, nodeId, segmentId, storageKey } = req.query;
    if (log.projectId !== projectId && typeof projectId === "string" && typeof nodeId === "string"
        && typeof segmentId === "string" && typeof storageKey === "string") {
      const episode = db.getDramaEpisodeByCanvasId(projectId), project = db.getCanvasProject(projectId);
      if (episode && project) {
        const matches = [...segmentExecutionTargets(project.nodes, {kind:"episode",id:episode.id}).entries()]
          .filter(([, target]) => target.nodeId === nodeId && target.segmentId === segmentId);
        if (matches.length === 1 && findVerifiedInheritedClipCandidate(db, {episodeId:episode.id,projectId,nodeId,segmentId,
            targetId:matches[0][0],storageKey,generationLogId:log.id}))
          return void res.json({ok:true,exists:true,inherited:true});
      }
    }
    if (log.projectId !== req.query.projectId || log.nodeId !== req.query.nodeId || log.segmentId !== req.query.segmentId
        || log.status !== "success" || !log.runtimeTaskId || !log.outputs.some(out => out.storageKey === req.query.storageKey))
      return void res.status(409).json({ ok: false, error: "此历史任务的对象、成片或成功回执与所选版本不符" });
    res.json({ ok: true, exists: true });
  });
  // Read an exact historical receipt without scanning/truncating a project log page.
  app.get("/generation-logs/:id", (req, res) => {
    const log = db.getGenerationLog(req.params.id);
    if (!log) return void res.status(404).json({ ok: false, error: "生成记录不存在" });
    res.json({ ok: true, log });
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
        // 存储层负责轻量投影，等待原因在移除参数前提取。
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
    const responseLogs = logs.map(withMediaDuration);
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
}

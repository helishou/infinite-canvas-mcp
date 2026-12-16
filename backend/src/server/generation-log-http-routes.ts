import type { BackendEventBus } from "../events.js";
import type { GenerationLog, GenerationLogStatus } from "../db.js";
import type { GenerationLogInput, LogDeleteScope, Stores } from "../stores/types.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";

export function registerGenerationLogHttpRoutes(app: Express, { db, stores, events }: {
  db: BackendDatabase;
  events: BackendEventBus;
  stores: Pick<Stores, "logs">;
}) {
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
}

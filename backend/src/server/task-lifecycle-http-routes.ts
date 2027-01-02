import { checkH3StopBinding } from "../canvas/h3-stop-binding.js";
import { publicRecoverySummary } from "../drama/media-recovery.js";
import type { RuntimeTaskStatus } from "../db.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import { h3ConfirmationSchema } from "@basketikun/canvas-agent/generation-contract";
import { CANVAS_TASK_STATUS_ROUTE, H3_CONFIRMATION_ROUTE, CANVAS_TASKS_PATH, CANVAS_TASK_ROUTE, canvasTaskActionRoute } from "@basketikun/canvas-agent/generation-api";
import { resolveTaskLivePreview } from "../canvas/engine-preview.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";
import type { ServerDeps } from "../server.js";

export function registerTaskLifecycleHttpRoutes(app: Express, { db, stores, events, deps }: {
  db: BackendDatabase;
  stores: Stores;
  events: BackendEventBus;
  deps: Pick<ServerDeps, "cancelTask" | "reclaimTask" | "retryTask" | "resolveH3Confirmation">;
}) {
  const missingTask = (id: string) => {
    const tombstone = stores.tasks.getTombstone(id);
    return tombstone ? { status: 410, body: { ok: false, code: "TASK_HISTORY_PRUNED", retryable: false, ...tombstone, error: "任务历史已被容量清理，原始结果不可恢复" } }
        : { status: 404, body: { ok: false, code: "TASK_NOT_FOUND", error: "task not found" } };
  };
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
    const taskIds = taskId ? [taskId] : list(req.query.taskIds);
    if (taskIds.length) {
      const tasks = useSummary
        ? stores.tasks.listSummaries({ taskIds })
        : taskIds.flatMap(id => {
            const task = stores.tasks.get(id);
            return task ? [task] : [];
          });
      return void res.json({ ok: true, tasks });
    }
    const filter = {
      status: status as RuntimeTaskStatus | undefined,
      kind,
      model,
      scope,
      projectId: typeof req.query.projectId === "string" ? req.query.projectId : undefined,
      nodeIds: list(req.query.nodeIds),
      segmentIds: list(req.query.segmentIds),
      limit: Number(req.query.limit || 500),
      offset: Number(req.query.offset || 0),
    };
    const tasks = useSummary ? stores.tasks.listSummaries(filter) : stores.tasks.list(filter);
    res.json({ ok: true, tasks });
  });
  app.get(CANVAS_TASK_STATUS_ROUTE, (req, res) => {
    const task = db.getTaskStatus(req.params.id);
    if (!task) { const missing = missingTask(req.params.id); return void res.status(missing.status).json(missing.body); }
    res.json({ ok: true, task: { id: task.id, status: task.status } });
  });
  app.get(CANVAS_TASK_ROUTE, async (req, res) => {
    const task = stores.tasks.get(req.params.id);
    if (!task) { const missing = missingTask(req.params.id); return void res.status(missing.status).json(missing.body); }
    // 影策媒体恢复检查点 json:"-"：对外只透 canRecoverMedia 摘要，不暴露私有 params.mediaRecovery。
    const recovery = publicRecoverySummary(task.params, task.status);
    const publicTask = recovery
      ? { ...task, params: { ...task.params, mediaRecovery: undefined }, canRecoverMedia: recovery.canRecoverMedia, recoveryStage: recovery.stage }
      : task;
    res.json({
      ok: true,
      task: publicTask,
      // 状态核对只读持久任务和恢复摘要，不等待引擎预览，也不加载任务事件历史。
      ...(req.query.view === "receipt" ? {} : {
        preview: await resolveTaskLivePreview(stores, req.params.id),
        events: stores.tasks.events(req.params.id, Number(req.query.after || 0)),
      }),
    });
  });
  app.post(H3_CONFIRMATION_ROUTE, (req, res) => {
    if (!deps.resolveH3Confirmation) return void res.status(501).json({ ok: false, error: "H3 confirmation unavailable" });
    const parsed = h3ConfirmationSchema.safeParse(req.body);
    if (!parsed.success)
      return void res.status(400).json({ ok: false, error: "H3 确认需要 action、segmentId 和 expectedRevision" });
    try {
      const task = deps.resolveH3Confirmation(String(req.params.id), parsed.data);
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
  app.post(canvasTaskActionRoute("cancel"), async (req, res) => {
    let current: ReturnType<typeof stores.tasks.get> | undefined;
    try {
      const taskId = String(req.params.id);
      current = stores.tasks.get(taskId);
      if (req.body?.binding !== undefined) {
        const releasedBinding = checkH3StopBinding(stores, taskId, current ?? null, req.body.binding);
        if (releasedBinding) return void res.json({ ok: true, releasedBinding });
      }
      if (!current) { const missing = missingTask(taskId); return void res.status(missing.status).json(missing.body); }
      const requested = deps.cancelTask
        ? await deps.cancelTask(current)
        : stores.tasks.cancel(taskId);
      const localVideo = current.kind === "canvas-h3-run" || current.kind === "canvas-video";
      const task = localVideo ? stores.tasks.get(taskId) : requested;
      if (!task || (localVideo && task.status !== "cancelled")) {
        const terminal = task?.status === "succeeded" || task?.status === "failed";
        return void res.status(409).json({
          ok: false,
          code: terminal ? "TASK_TERMINAL" : "TASK_CANCEL_NOT_APPLIED",
          error: terminal ? "任务已结束" : "画布任务尚未取消",
          task: { id: taskId, status: task?.status },
        });
      }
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
      if ((error as { code?: string })?.code === "TASK_BINDING_CHANGED") {
        return void res.status(409).json({ ok: false, error: message, code: "TASK_BINDING_CHANGED" });
      }
      if (current) current = stores.tasks.get(current.id);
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
      if (!current) { const missing = missingTask(taskId); return void res.status(missing.status).json(missing.body); }
      if (!deps.reclaimTask) return void res.status(409).json({ ok: false, error: "回捞执行器未注册", code: "RECLAIM_UNAVAILABLE" });
      const task = await deps.reclaimTask(current);
      events.publish({ type: "task.updated", entityId: task.id, payload: task });
      res.json({ ok: true, task });
    } catch (error) {
      const failure = error as Error & { code?: string; taskId?: string };
      res.status(409).json({ ok: false, error: failure.message, ...(failure.code ? { code: failure.code } : {}),
        ...(failure.taskId ? { taskId: failure.taskId } : {}) });
    }
  });
  app.post(canvasTaskActionRoute("retry"), async (req, res) => {
    try {
      const taskId = String(req.params.id);
      const current = stores.tasks.get(taskId);
      if (!current) { const missing = missingTask(taskId); return void res.status(missing.status).json(missing.body); }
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
}

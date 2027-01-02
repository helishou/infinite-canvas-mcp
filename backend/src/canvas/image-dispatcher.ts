import { statSync } from "node:fs";
import crypto from "node:crypto";
import sharp from "sharp";
import { imageSlotStatus, imageSourceStatus } from "./image-result-slots.js";
import type { ResolvedConfig } from "../config.js";
import type { RuntimeTask } from "../db.js";
import type { DirectImageBackend } from "../engine-contract/chatgpt-image.js";
import type { GenerationLogStore, Stores } from "../stores/types.js";
import { beginChannelTask, channelIdOfModel, waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import type { WorkflowCatalog } from "../engine-contract/workflow-catalog.js";
import type { BackendEventBus } from "../events.js";
import { prepareCanvasGenerationTarget } from "./generation-target.js";
import { commandFingerprint } from "./collaboration.js";
import { generationSettingsSnapshot, workflowGenerationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import { ImageInputMedia, prepareFrozenReferences } from "./image-input-media.js";
import { ImageProviders, mediaFromTask } from "./image-providers.js";
import {
  CanvasImagePlanner, executionImageInputs,
  type CanvasImageExecutionPlan, type CanvasImageGenerationInput, type CanvasImageGenerationResult,
} from "./image-execution-plan.js";

export type { CanvasImageReference } from "../engine-contract/contracts.js";
export { adaptFlux2KleinWorkflow } from "./image-engine-fields.js";
export {
  IMAGE_RESOLUTION_PIXELS, resolveImageSize, executionImageInputs,
  type CanvasImageGenerationInput, type CanvasImageGenerationResult,
} from "./image-execution-plan.js";

type DispatcherHooks = {
  onCompleted?: (
    result: CanvasImageGenerationResult,
    task: RuntimeTask,
  ) => Promise<void> | void;
  onFailed?: (error: Error, task: RuntimeTask) => Promise<void> | void;
};

function imageCount(input: CanvasImageGenerationInput) {
  return Math.max(1, Math.min(4, Math.floor(input.count || 1)));
}

/** Persist the same display defaults in the task and its log, without modifying provider input. */
function imageTaskSettings(input: CanvasImageGenerationInput) {
  return {
    size: input.size || `${input.width || 1024}x${input.height || 1024}`,
    quality: input.quality || "auto",
    count: imageCount(input),
  };
}

function imageIntentFingerprint(input: CanvasImageGenerationInput) {
  return commandFingerprint({
    ...(input.executionOnly ? { executionOnly: true } : {}),
    sourceNodeId: input.sourceNodeId || input.nodeId,
    model: input.model,
    prompt: input.prompt,
    size: input.size,
    width: input.width,
    height: input.height,
    quality: input.quality,
    count: input.count,
    imageIds: input.imageIds,
    loopOutput: input.loopOutput,
    references: input.references,
    loopInputImages: input.loopInputImages,
    params: input.params,
    referenceNodeIds: input.referenceNodeIds,
    maskEdit: input.maskEdit,
  });
}

/**
 * 画布唯一的图片生成入口。
 * 前端按钮和 MCP 都只负责提交这个标准请求，模型差异留在这里处理。
 */
export class CanvasImageDispatcher {
  private readonly active = new Set<string>();
  private readonly inputs: ImageInputMedia;
  private readonly planner: CanvasImagePlanner;
  private readonly providers: ImageProviders;

  constructor(
    config: ResolvedConfig,
    private readonly stores: Stores,
    directImage: DirectImageBackend,
    private readonly workflows: WorkflowCatalog,
    _events?: BackendEventBus,
  ) {
    this.inputs = new ImageInputMedia(config, stores);
    this.planner = new CanvasImagePlanner(stores, directImage, workflows);
    this.providers = new ImageProviders(stores, directImage, this.inputs);
  }

  private get logs(): GenerationLogStore {
    return this.stores.logs;
  }

  start(input: CanvasImageGenerationInput, hooks?: DispatcherHooks) {
    let plan = this.planner.plan(prepareFrozenReferences(this.inputs.prepareReferences(input)));
    const taskId = plan.input.clientTaskId || `canvas-${crypto.randomUUID()}`;
    const existing = this.stores.tasks.get(taskId);
    if (existing)
      return { taskId: existing.id, logId: undefined, executor: plan.executor };
    if (this.stores.tasks.getTombstone?.(taskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${taskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
    const active = this.findActiveTask(plan.input);
    if (active)
      return {
        taskId: active.id,
        logId: undefined,
        executor: active.executor || plan.executor,
      };
    const prepared = prepareCanvasGenerationTarget(this.stores, { ...plan.input, mode: "image" }, taskId);
    plan = { ...plan, input: prepared.command as CanvasImageGenerationInput };
    const normalized = plan.input;
    const project = prepared.project;
    const persistedReferences =
      normalized.references?.map((reference) => ({
        id: reference.id,
        name: reference.name,
        dataUrl: reference.dataUrl,
        storageKey: reference.storageKey,
        url: reference.url,
        mimeType: reference.mimeType,
        sha256: reference.sha256,
      })) || [];
    const task = this.stores.tasks.create(
      taskId,
      "canvas-image",
      {
        ...normalized,
        clientTaskId: undefined,
        references: persistedReferences,
      },
      {
        projectId: normalized.projectId,
        nodeId: normalized.nodeId,
        executor: plan.executor,
        model: normalized.model,
        ...(normalized.runTarget ? { runTarget: normalized.runTarget } : {}),
        ...imageTaskSettings(normalized),
        resultPolicy: normalized.resultPolicy || "replace-active",
        imageTargetSize: normalized.imageIds && prepared.targetSize ? prepared.targetSize : undefined,
        entityImageTarget: prepared.entityImageTarget,
      },
    );
    try {
      if (project) this.stores.projects.applyOperations(normalized.projectId!, Number(project.revision || 0), [...prepared.createOperations, {
        type: "update_node", id: normalized.nodeId!,
        metadata: { runtimeTaskId: task.id, status: "loading", runProgress: 0,
          ...(prepared.createOperations.length ? {} : imageSlotStatus(project, normalized.nodeId!, normalized.imageIds, "loading")) },
        metadataDelete: ["errorDetails"],
      }, ...(normalized.loopOutput ? [] : imageSourceStatus(project, normalized.nodeId!, normalized.sourceNodeId, task.id, "loading", true))], { operationId: `image-task-bind:${task.id}`, runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "图片生成任务" } });
    } catch (error) {
      this.stores.tasks.update(task.id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    const logId = this.startLog(plan, task.id);
    this.enqueue({ ...plan, input: { ...normalized, clientTaskId: taskId } }, task, logId, Date.now(), hooks);
    return { taskId: task.id, logId, executor: plan.executor };
  }

  private startLog(plan: CanvasImageExecutionPlan, taskId: string) {
    const normalized = plan.input;
    if (!normalized.projectId) return null;
    const { size, quality, count } = imageTaskSettings(normalized);
    const currentWorkflowFields = plan.workflow ? this.workflows.getConfig?.(plan.workflow)?.fields || [] : [];
    const currentWorkflowFieldIds = new Set(currentWorkflowFields.map((field) => field.id));
    const staleWorkflowFieldIds = plan.executor === "comfy-workflow"
      ? Object.keys(normalized.params || {}).filter((key) => key.startsWith("f_") && !currentWorkflowFieldIds.has(key))
      : [];
    const historicalWorkflowFields = staleWorkflowFieldIds.length
      ? this.workflows.getFieldDefinitionsByIds?.(staleWorkflowFieldIds) || []
      : [];
    const workflowFields = [...currentWorkflowFields, ...historicalWorkflowFields];
    return this.logs.create({
      projectId: normalized.projectId,
      nodeId: normalized.nodeId,
      status: "running",
      platform: "canvas-image",
      workflow: plan.workflow || "",
      model: normalized.model,
      taskMode: executionImageInputs(normalized).length ? "i2i" : "t2i",
      prompt: normalized.prompt,
      references:
        normalized.references?.map((reference) => ({
          name: reference.name,
          mimeType: reference.mimeType,
          storageKey: reference.storageKey,
        })) || [],
      inputCounts: {
        references: normalized.references?.length || 0,
        loopInputs: normalized.loopInputImages?.length || 0,
        count,
      },
      runtimeTaskId: taskId,
      startedAt: new Date().toISOString(),
      durationMs: 0,
      outputs: [],
      params: {
        size,
        quality,
        generationSettings: plan.executor === "comfy-workflow"
          ? workflowGenerationSettingsSnapshot(normalized.params, workflowFields)
          : generationSettingsSnapshot(normalized.params, {
              size,
              ...(normalized.width ? { width: normalized.width } : {}),
              ...(normalized.height ? { height: normalized.height } : {}),
              quality,
              count,
              executor: plan.executor,
              ...(normalized.runTarget ? { runTarget: normalized.runTarget } : {}),
            }, workflowFields),
        ...(normalized.loopInputImages?.length ? { loopInputImages: normalized.loopInputImages.map((image) => ({ name: image.name, mimeType: image.mimeType, storageKey: image.storageKey, url: image.url })) } : {}),
      },
    }).id;
  }

  private findActiveTask(input: CanvasImageGenerationInput) {
    if (!input.projectId || (!input.sourceNodeId && !input.nodeId)) return null;
    const sourceNodeId = input.sourceNodeId || input.nodeId;
    const fingerprint = imageIntentFingerprint(input);
    for (const status of ["running", "queued"] as const) {
      const active = this.stores.tasks.list({ kind: "canvas-image", status, projectId: input.projectId, limit: 500 }).find((task) => {
        const current = task.input as CanvasImageGenerationInput;
        const currentSource = current.sourceNodeId || current.nodeId;
        if (currentSource !== sourceNodeId) return false;
        return imageIntentFingerprint(current) === fingerprint;
      });
      if (active) return active;
    }
    return null;
  }

  async retry(task: RuntimeTask) {
    if (task.kind !== "canvas-image")
      throw new Error(`任务类型 ${task.kind} 不是画布图片任务`);
    const previous = task.input as CanvasImageGenerationInput;
    const input = {
      ...previous,
      ...(previous.loopOutput ? { nodeId: previous.sourceNodeId, imageIds: undefined } : {}),
      clientTaskId: `canvas-retry-${crypto.randomUUID()}`,
    };
    const result = this.start(input);
    const retried = this.stores.tasks.get(result.taskId);
    if (!retried) throw new Error("重试任务创建失败");
    this.stores.tasks.addEvent(retried.id, "retry", { parentTaskId: task.id });
    return retried;
  }

  /** Backend 重启后恢复外层画布图片任务；子执行器按固定 childTaskId 复用已有任务。 */
  resume(task: RuntimeTask) {
    if (
      task.kind !== "canvas-image" ||
      !["queued", "running"].includes(task.status)
    )
      return;
    const current = this.stores.tasks.get(task.id);
    if (this.active.has(task.id) || current?.status !== task.status || current.kind !== task.kind) return;
    const input = task.input as CanvasImageGenerationInput;
    const log = this.logs.list({ runtimeTaskId: task.id, limit: 1 })[0];
    let plan: CanvasImageExecutionPlan;
    try {
      const paidRecovery = task.status === "running" && task.executor !== "local-style-transfer";
      const project = paidRecovery ? (input.projectId ? this.stores.projects.get(input.projectId) : null) : this.canvasTarget(input);
      const node = project && (project.nodes as Array<Record<string, unknown>>).find((node) => node.id === input.nodeId);
      const meta = node?.metadata as Record<string, unknown> | undefined;
      if (paidRecovery) {
        // Restart only reads this attempt's archived output. An in-process ID for a
        // synchronous image POST is not a provider receipt and cannot deduplicate a new POST.
        const child = this.stores.tasks.get(`image-child-${task.id}`);
        const archived = mediaFromTask(task);
        const owned = child?.parentTaskId === task.id && child.kind.startsWith("image:");
        const media = archived.length ? archived : owned && child.status === "succeeded" ? mediaFromTask(child) : [];
        if (!media.length) throw new Error(owned && child.error ? child.error : "图片请求已中断，未找到原任务的成图回执；旧任务已结束，未自动重跑");
        for (const item of media) {
          const file = item.storageKey && this.stores.media.meta(item.storageKey);
          if (!file || !file.mimeType.startsWith("image/") || !file.bytes || statSync(file.filePath, {throwIfNoEntry: false})?.size !== file.bytes)
            throw new Error("原图片回执的本地文件不可用；已保留记录，未自动重跑");
          item.url = this.stores.media.url(file);
        }
        const receipt = task.result?.actualSubmission as {seed?: number} | undefined;
        const result = {taskId: task.id, media, seed: receipt?.seed,
          ...(task.result?.partialError ? { failure: new Error(String(task.result.partialError)) } : {})};
        const hooks = input.projectId && input.nodeId && meta?.runtimeTaskId === task.id ? this.canvasHooks(input) : undefined;
        if (project && !hooks && input.nodeId) {
          const ops = imageSourceStatus(project, input.nodeId, input.sourceNodeId, task.id, "success");
          if (ops.length) this.stores.projects.applyOperations(input.projectId!, Number(project.revision || 0), ops, {
            runtimeWrite: true, source: {clientId: `task:${task.id}`, kind: "task", label: "回收原图片任务"},
          });
        }
        // Unbound/superseded nodes must not be rewritten; the original result remains in history.
        return this.finish(task, result, hooks, log?.id || null, Date.parse(task.createdAt)).catch(err => {
          if (this.stores.tasks.get(task.id)?.status !== "running") return;
          const message = err instanceof Error ? err.message : String(err);
          const failed = this.stores.tasks.update(task.id, {status: "failed", error: message});
          if (input.projectId && input.nodeId) this.stores.projects.markCanvasImageTaskFailed(failed, {projectId:input.projectId, nodeId:input.nodeId}, message);
        });
      }
      if (project && meta?.runtimeTaskId !== task.id) throw new Error("图片任务已失去节点绑定，不恢复旧任务");
      plan = this.planner.plan(input);
      if (task.status === "running" && plan.executor !== "local-style-transfer")
        throw new Error("原本地风格迁移执行器已变化；保留记录，未启动收费渠道");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.stores.tasks.update(task.id, {
        status: "failed",
        error: message,
      });
      if (input.projectId && input.nodeId) this.stores.projects.markCanvasImageTaskFailed(task, { projectId: input.projectId, nodeId: input.nodeId }, message);
      return;
    }
    return this.enqueue(plan, task, log?.id || null, Date.parse(task.createdAt) || Date.now());
  }

  private enqueue(
    plan: CanvasImageExecutionPlan,
    task: RuntimeTask,
    logId: string | null,
    startedAt: number,
    hooks?: DispatcherHooks,
  ) {
    const normalized = plan.input;
    const effectiveHooks =
      hooks ||
      (normalized.projectId && normalized.nodeId
        ? this.canvasHooks(normalized)
        : undefined);
    this.active.add(task.id);
    return withChannelSlot(
      this.stores, "image", String(normalized.params?.channelId || "") || channelIdOfModel(normalized.model),
      () => this.execute(plan, task, effectiveHooks, logId, startedAt),
      waitReasonHooks(this.stores, task.id, logId),
    ).catch(async (error) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      const current = this.stores.tasks.get(task.id);
      if (current?.status === "cancelled") return;
      if (current && current.status !== "failed") {
        this.stores.tasks.update(task.id, {
          status: "failed",
          error: failure.message,
        });
      }
      if (logId) {
        this.logs.update(logId, {
          status: "failed",
          error: failure.message,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
        });
      }
      await effectiveHooks?.onFailed?.(
        failure,
        this.stores.tasks.get(task.id) || task,
      );
    }).finally(() => this.active.delete(task.id));
  }

  private async execute(
    plan: CanvasImageExecutionPlan,
    task: RuntimeTask,
    hooks?: DispatcherHooks,
    logId: string | null = null,
    startedAt = Date.now(),
  ) {
    if (!beginChannelTask(this.stores.tasks, task, { progress: 0.02 })) return;
    const result = await this.dispatch(plan, task.id);
    if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
    // 画幅验收已移除：工作流输出尺寸由工作流自身决定，不再按请求比例判失败，仅回填真实宽高。
    if (plan.executor === "comfy-workflow") {
      for (const media of result.media) {
        if (!media.storageKey) continue;
        try {
          const actual = await sharp(await this.stores.media.read(media.storageKey)).metadata();
          media.width = actual.width ?? null;
          media.height = actual.height ?? null;
        } catch {
          // 读不到尺寸时保留 executor 返回值，不做验收拦截。
        }
      }
    }
    if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
    await this.finish(task, result, hooks, logId, startedAt);
  }

  private async finish(task: RuntimeTask, result: CanvasImageGenerationResult, hooks: DispatcherHooks | undefined, logId: string | null, startedAt: number) {
    // 引擎回传的实际 seed 写进任务结果与日志 actualSubmission（沿用 db.writeBackH3Task 的回写范式），
    // 前端「实际提交配置」据此显示 Seed；seed=0 合法，用 ?? 不用 ||。
    const actualSubmission = typeof result.seed === "number" && Number.isFinite(result.seed) ? { seed: result.seed } : undefined;
    const taskResult = { media: result.media, ...(actualSubmission ? { actualSubmission } : {}) };
    // Persist the local output before either user-facing writeback or notification.
    this.stores.tasks.update(task.id, {result: {...taskResult, ...(result.failure ? {partialError: result.failure.message} : {})}});
    await hooks?.onCompleted?.(result, { ...task, status: "succeeded", progress: 1, result: taskResult });
    if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
    if (result.failure) {
      this.stores.tasks.update(task.id, { status: "failed", error: result.failure.message });
      this.stores.tasks.addEvent(task.id, "result", { media: result.media, partial: true, error: result.failure.message });
      if (logId) this.logs.update(logId, {
        status: "failed", error: result.failure.message,
        outputs: result.media.map((media) => ({ url: media.url, storageKey: media.storageKey, mimeType: media.mimeType })),
        finishedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
      });
      return;
    }
    this.stores.tasks.update(task.id, {
      status: "succeeded",
      progress: 1,
      result: taskResult,
    });
    this.stores.tasks.addEvent(task.id, "result", taskResult);
    if (logId) {
      const currentParams = this.logs.get?.(logId)?.params;
      this.logs.update(logId, {
        status: "success",
        ...(actualSubmission ? { params: { ...(currentParams && typeof currentParams === "object" ? currentParams : {}), actualSubmission } } : {}),
        outputs: result.media.map((media) => ({
          url: media.url,
          storageKey: media.storageKey,
          mimeType: media.mimeType,
          width: media.width,
          height: media.height,
        })),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
      });
    }
  }

  private canvasTarget(input: CanvasImageGenerationInput) {
    if (!input.nodeId) return null; // 仅带 projectId 的请求仍可用于日志归属，不绑定节点。
    if (!input.projectId) throw new Error("画布图片任务指定 nodeId 时必须提供 projectId");
    const project = this.stores.projects.get(input.projectId);
    if (!project || !Array.isArray(project.nodes) || !project.nodes.some((node) => (node as Record<string, unknown>).id === input.nodeId)) throw new Error("画布图片生成目标不存在（画布可能尚未保存到后端），未启动模型；请重试");
    if (input.imageIds) {
      const node = project.nodes.find((node) => (node as Record<string, unknown>).id === input.nodeId) as Record<string, any>;
      const isSmartGenerationNode = node.type === "config" && node.metadata?.smart === true;
      if ((!isSmartGenerationNode && node.type !== "image") || input.imageIds.length !== imageCount(input)
        || new Set(input.imageIds).size !== input.imageIds.length
        || input.imageIds.some((id) => !node.metadata?.images?.some((image: { id: string }) => image.id === id))) {
        throw new Error("图片结果槽与生成数量或目标节点不匹配，未启动模型");
      }
    }
    return project;
  }

  private async dispatch(
    plan: CanvasImageExecutionPlan,
    taskId: string,
  ): Promise<CanvasImageGenerationResult> {
    const input = prepareFrozenReferences(plan.input);
    if (plan.executor === "engine-image")
      return this.providers.dispatchEngineImage(input, taskId, plan.engine);
    if (plan.executor === "direct-image")
      return this.providers.dispatchDirect(input, taskId);
    if (plan.executor === "local-style-transfer")
      return this.providers.dispatchStyleTransfer(input, taskId);
    const workflow = plan.workflow;
    if (!workflow) throw new Error(`画布图片执行计划不完整：${input.model}`);
    const count = imageCount(input);
    // 保持网页原有批量并发语义，但所有子任务归属同一父任务，取消覆盖整批。
    const results = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
      const suffix = count > 1 ? `-${index}` : "";
      const result = await this.dispatchWorkflow(input, taskId, workflow, suffix);
      return result.media.map((media) => ({ ...media, ...(input.imageIds ? { imageId: input.imageIds[index] } : {}) }));
    }));
    const rejected = results.filter((result) => result.status === "rejected");
    if (rejected.length === count) throw rejected[0].status === "rejected" ? rejected[0].reason : new Error("图片批量生成全部失败");
    const media = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const failure = rejected.length
      ? new Error(rejected.map((result) => result.status === "rejected" ? String(result.reason) : "").filter(Boolean).join("；"))
      : media.length >= count ? undefined : new Error(`图片批量生成只返回了 ${media.length}/${count} 张结果`);
    return { taskId, media, ...(failure ? { failure } : {}) };
  }

  cancel(id: string) {
    const childIds = this.providers.cancelChildren(id);
    const task = this.stores.tasks.get(id);
    if (!task || !["queued", "running"].includes(task.status))
      throw new Error(`任务状态 ${task?.status || "unknown"} 不可取消`);
    const updated = this.stores.tasks.cancel(id);
    this.stores.tasks.addEvent(id, "cancelled", {
      taskId: id,
      childTaskIds: childIds,
    });
    const input = task.input as CanvasImageGenerationInput;
    if (input.projectId && input.nodeId) this.stores.projects.markCanvasImageTaskFailed(updated, { projectId: input.projectId, nodeId: input.nodeId }, "");
    const log = this.logs.list({ runtimeTaskId: id, limit: 1 })[0];
    if (log) this.logs.update(log.id, { status: "cancelled", finishedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(task.createdAt) });
    return updated;
  }

  private async dispatchWorkflow(
    input: CanvasImageGenerationInput,
    taskId: string,
    workflowName: string,
    suffix = "",
  ): Promise<{ media: Array<{ url: string; mimeType: string } & Record<string, unknown>> }> {
    void input; void taskId; void workflowName; void suffix;
    throw new Error("画布本地工作流模型已下线：请改用执行引擎（engine-local）里的同名模型");
  }

  private canvasHooks(input: CanvasImageGenerationInput): DispatcherHooks {
    return {
      onCompleted: async (result, task) => {
        const written = this.stores.projects.writeBackCanvasImageTask(
          result.failure ? { ...task, status: "failed", error: result.failure.message } : task,
          {
            projectId: input.projectId!,
            nodeId: input.nodeId!,
            prompt: input.prompt,
            model: input.model,
            references: input.references?.map((reference) => ({
              storageKey: reference.storageKey,
              url: reference.url,
              name: reference.name,
            })),
            resultPolicy: input.resultPolicy,
            imageIds: input.imageIds,
          },
          result.media.map((media) => ({ ...media })),
        );
        if (!written) return;
        // 正式制作资产实体节点的生成结果还要写回制作台资产卡与实体节点权威图，
        // 否则资产卡一直显示未生成、后续取参考图仍读不到这张图。普通生成节点没有
        // productionEntity 绑定，sync 会明确跳过，不改变既有画布生成行为。
        const saved = (written.project.nodes as Array<Record<string, any>> | undefined)
          ?.find(node => node.id === input.nodeId)?.metadata;
        const storedKey = String(saved?.storageKey || "");
        // Shared references have already followed their local/write-through policy in the ops transaction.
        // Never re-adopt an unchanged cover as the result of a different outfit, partial batch or stale task.
        if (result.failure || saved?.sharedAssetReference || saved?.inputOutdated || !storedKey
          || !result.media.some(media => media.storageKey === storedKey)) return;
        try {
          this.stores.projects.syncProductionAssetImageWriteBack({
            projectId: input.projectId!, nodeId: input.nodeId!, storageKey: storedKey, taskId: task.id,
          });
        } catch {
          // 制作台回写失败不改变生成任务已完成的事实；后续采用或流水线对账仍可补齐。
        }
      },
      onFailed: async (error, task) => {
        this.stores.projects.markCanvasImageTaskFailed(
          task,
          { projectId: input.projectId!, nodeId: input.nodeId! },
          error.message,
        );
      },
    };
  }
}

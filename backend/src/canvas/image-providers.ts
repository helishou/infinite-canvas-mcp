import { StyleTransferRunner, type StyleTransferParams } from "./style-transfer.js";
import { CanvasEngineClient, generateImagesOpenAI, importEngineMedia } from "./engine-client.js";
import type { DirectImageBackend } from "../engine-contract/chatgpt-image.js";
import type { Stores, TaskStore } from "../stores/types.js";
import type { RuntimeTask } from "../db.js";
import { findChannelConfig, type EngineChannelTarget } from "./engine-channel.js";
import { decodeChannelModel, modelOptionName, resolveConfiguredModelIdentity, modelIdentityError } from "./model-workflow.js";
import { imageWorkflowFieldValues } from "./image-engine-fields.js";
import type { ImageInputMedia } from "./image-input-media.js";
import {
  executionImageInputs, resolveImageSize,
  type CanvasImageGenerationInput, type CanvasImageGenerationResult,
} from "./image-execution-plan.js";

/** Own provider-facing IDs only while a submission or its media import is in flight. */
export class ImageProviders {
  private readonly childTasks = new Map<string, Set<string>>();
  /** 本地子任务 id → 引擎任务 id（配置了执行引擎时才有值）。 */
  private readonly engineTasks = new Map<string, { taskId: string; target: EngineChannelTarget }>();
  private readonly styleTransfer = new StyleTransferRunner();

  constructor(
    private readonly stores: Stores,
    private readonly directImage: DirectImageBackend,
    private readonly inputs: ImageInputMedia,
  ) {}

  async dispatchEngineImage(
    input: CanvasImageGenerationInput,
    taskId: string,
    target: EngineChannelTarget,
  ) {
    const engine = new CanvasEngineClient(target.baseUrl, target.token);
    const workflowName = target.model;
    const references = executionImageInputs(input);
    // 预检要走本次「参考图张数 + 提示词」真实路由到的那条流，而不是 /v1/models 的
    // 0 图默认详情（全能模型那条是文生图流，0 图槽）——否则带参考图会被误拦。
    const info = input.executionOnly ? await engine.modelInfo(workflowName, { referenceCount: references.length, executionOnly: true, image: true })
      : await engine.modelInfoForRequest(workflowName, { prompt: input.prompt, referenceCount: references.length });
    if (input.executionOnly && info.dynamicRouting) throw new Error("EXECUTION_ONLY_LLM_ROUTE_REQUIRED: 请选择固定工作流");
    // channelId routes the Canvas request, not a workflow field. Keep the
    // stored channel identity in the task, but never send it as a node input.
    const { channelId: _routingChannel, ...workflowParams } = input.params || {};
    const { fieldValues } = imageWorkflowFieldValues(input, info.dynamicRouting ? [] : info.fields, workflowParams);
    const slots = info.imageInput.fieldIds;
    if (!info.dynamicRouting && references.length > slots.length) {
      throw new Error(`工作流「${workflowName}」只有 ${slots.length} 个图片输入槽，本轮需要 ${references.length} 张（${input.loopInputImages?.length || 0} 张循环图 + ${input.references?.length || 0} 张固定参考图）；请减少参考输入或更换工作流`);
    }
    if (!info.dynamicRouting && !info.imageInput.counts.includes(references.length)) {
      throw new Error(`工作流「${workflowName}」不支持 ${references.length} 张参考图；可用输入张数：${info.imageInput.counts.join("、") || "无"}，未提交生成任务`);
    }
    const images: string[] = [];
    for (const reference of references) {
      images.push(await this.inputs.referenceDataUrl(await this.inputs.modelReference(reference, taskId)));
    }

    const childTaskId = `engine-child-${taskId}`;
    return this.withChild(taskId, childTaskId, async () => {
      // 尺寸/质量这类标准参数必须一起发：只发 fields 的话，引擎只能套工作流默认值，
      // 用户在画布上选 16:9 会毫无效果（工作流里 width/height 还是默认的 1280x1920）。
      const size = resolveImageSize(input);
      const started = await engine.generateImages({
        model: workflowName,
        ...(input.executionOnly ? { executionOnly: true } : {}),
        prompt: input.prompt,
        fields: fieldValues,
        images,
        ...(size ? { size } : {}),
        ...(input.quality ? { quality: input.quality } : {}),
        ...(input.count ? { count: input.count } : {}),
      });
      if (started.taskId) this.engineTasks.set(childTaskId, { taskId: started.taskId, target });
      this.assertNotCancelled(taskId);
      const media = await importEngineMedia(this.stores.media, started.media, (url) => engine.fetchMedia(url));
      if (!media.length) throw new Error(`执行引擎没有回传任何产物（${workflowName}）`);
      return {
        taskId,
        media,
        ...(typeof started.seed === "number" && Number.isFinite(started.seed) ? { seed: started.seed } : {}),
      };
    });
  }

  async dispatchDirect(
    input: CanvasImageGenerationInput,
    taskId: string,
  ) {
    const references = await Promise.all(
      executionImageInputs(input).map(async (reference) =>
        this.inputs.readReference(await this.inputs.modelReference(reference, taskId)),
      ),
    );
    const childTaskId = `image-child-${taskId}`;
    return this.withChild(taskId, childTaskId, async () => {
      const aiConfig = this.stores.settings.get("ai.config");
      // OpenAI 兼容渠道（含引擎渠道）：走画布自己的 /v1/images/*，不再依赖引擎包的 provider
      // Planner normalizes the model name; use the saved channel ID to avoid
      // executing a same-named model on a different provider.
      const selectedChannelId = String(input.params?.channelId || "").trim();
      const selected = selectedChannelId ? `${selectedChannelId}::${modelOptionName(input.model)}` : input.model;
      const identity = resolveConfiguredModelIdentity(aiConfig, selected);
      if (identity.status === "ambiguous" || (identity.status === "missing" && decodeChannelModel(selected))) throw modelIdentityError(selected, identity.status);
      const channel = findChannelConfig(aiConfig, selected);
      const provider = channel ? { baseUrl: channel.baseUrl, apiKey: channel.apiKey } : configuredProvider(aiConfig, input.params?.channelId);
      if (channel && channel.apiFormat === "openai") {
        const baseUrl = channel.baseUrl;
        if (!baseUrl) throw new Error(`渠道「${channel.channelId || input.model}」没有配置 baseUrl`);
        const result = await generateImagesOpenAI({
          baseUrl,
          token: channel.apiKey || undefined,
          model: modelOptionName(input.model).trim(),
          prompt: input.prompt,
          size: input.size || sizeFromDimensions(input.width, input.height),
          quality: input.quality,
          count: input.count,
          references: references.map((reference) => ({ mimeType: reference.mimeType, data: reference.data })),
          ...(channel.extraBody ? { extra: channel.extraBody } : {}),
        });
        const media: Array<{ url: string; storageKey?: string; mimeType: string; filename?: string; bytes?: number }> = result.blobs.map((blob) => {
          const file = this.stores.media.store(blob.data, { name: "openai-image.png", mimeType: blob.mimeType, category: "output" });
          return { url: this.stores.media.url(file), storageKey: file.storageKey, mimeType: blob.mimeType, filename: "openai-image.png", bytes: blob.data.length };
        });
        if (result.urls.length) {
          const imported = await importEngineMedia(this.stores.media, result.urls.map((url) => ({ url })), (target) => {
            const url = new URL(target, baseUrl);
            const origin = new URL(baseUrl).origin;
            // Gateway media may be relative or authenticated; never send the
            // provider token to a third-party CDN or follow an authenticated redirect.
            const token = channel.apiKey;
            return fetch(url, url.origin === origin && token
              ? { headers: { authorization: `Bearer ${token}` }, redirect: "error" } : undefined);
          });
          media.push(...imported.map((file) => ({ url: file.url, storageKey: file.storageKey, mimeType: file.mimeType, filename: file.filename, bytes: file.bytes })));
        }
        return { taskId, media };
      }
      const task = this.directImage.run(
        {
          model: input.model,
          prompt: input.prompt,
          size: input.size || sizeFromDimensions(input.width, input.height),
          quality: input.quality,
          count: input.count,
          references,
          apiUrl: provider?.baseUrl,
          authKey: provider?.apiKey,
        },
        undefined,
        childTaskId,
        {
          parentTaskId: taskId,
          projectId: input.projectId,
          nodeId: input.nodeId,
        },
      );
      const completed = await waitForTask(this.stores.tasks, task.id);
      return { taskId, media: mediaFromTask(completed) };
    });
  }

  /** 本地风格迁移：references[0] 是目标图，references[1] 是风格参考图；不依赖 prompt。 */
  async dispatchStyleTransfer(
    input: CanvasImageGenerationInput,
    taskId: string,
  ) {
    const references = executionImageInputs(input);
    if (references.length !== 2)
      throw new Error("风格迁移需要两张图：第一张是要处理的目标图，第二张是风格参考图");
    const [target, style] = await Promise.all(
      references.map(async (reference) =>
        this.inputs.materializeReference(await this.inputs.modelReference(reference, taskId)),
      ),
    );
    const childTaskId = `style-child-${taskId}`;
    return this.withChild(taskId, childTaskId, async () => {
      const params = (input.params || {}) as StyleTransferParams;
      const output = await this.styleTransfer.run(childTaskId, style.filePath, target.filePath, params);
      const stored = this.stores.media.store(output.data, {
        name: "style-transfer.png",
        mimeType: "image/png",
        category: "output",
      });
      this.stores.tasks.addEvent(taskId, "style_transfer", {
        kind: params.kind || "auto",
        strength: Number.isFinite(params.strength) ? params.strength : 1,
        keepBlack: Boolean(params.keepBlack),
        bgFollow: Boolean(params.bgFollow),
        log: output.log.slice(0, 4000),
      });
      return {
        taskId,
        media: [{
          url: this.stores.media.url(stored),
          storageKey: stored.storageKey,
          mimeType: "image/png",
          filename: "style-transfer.png",
          bytes: output.data.length,
          width: output.width,
          height: output.height,
        }],
      };
    });
  }

  cancelChildren(id: string) {
    const childIds = [...(this.childTasks.get(id) || [])];
    for (const childId of childIds) {
      const engineTask = this.engineTasks.get(childId);
      if (engineTask) {
        void new CanvasEngineClient(engineTask.target.baseUrl, engineTask.target.token).cancel(engineTask.taskId);
      }
      try {
        this.directImage.cancel(childId);
      } catch {
        /* 外层任务仍以取消为准 */
      }
      try {
        this.styleTransfer.cancel(childId);
      } catch {
        /* 进程可能已经结束 */
      }
    }
    return childIds;
  }

  private assertNotCancelled(taskId: string) {
    if (this.stores.tasks.get(taskId)?.status === "cancelled") throw new Error("图片任务已取消，未启动子执行器");
  }

  private async withChild<T>(taskId: string, childId: string, run: () => Promise<T>): Promise<T> {
    this.assertNotCancelled(taskId);
    const children = this.childTasks.get(taskId) || new Set<string>();
    children.add(childId);
    this.childTasks.set(taskId, children);
    try {
      return await run();
    } finally {
      this.engineTasks.delete(childId);
      children.delete(childId);
      if (!children.size) this.childTasks.delete(taskId);
    }
  }
}

function configuredProvider(
  value: unknown,
  channelId: unknown,
): { baseUrl?: string; apiKey?: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const config = value as Record<string, unknown>;
  const channels = Array.isArray(config.channels)
    ? config.channels.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  const wanted = String(channelId || "").trim();
  const channel =
    channels.find((item) => String(item.id || "") === wanted) ||
    (channels.length === 1 ? channels[0] : undefined);
  const baseUrl = String(channel?.baseUrl || config.baseUrl || "").trim();
  const apiKey = String(channel?.apiKey || config.apiKey || "").trim();
  return baseUrl || apiKey ? { baseUrl, apiKey } : undefined;
}

function sizeFromDimensions(width?: number, height?: number) {
  return width && height ? `${width}x${height}` : "1024x1024";
}

async function waitForTask(
  tasks: TaskStore,
  taskId: string,
): Promise<RuntimeTask> {
  for (;;) {
    const task = tasks.get(taskId);
    if (!task) throw new Error(`生成任务不存在：${taskId}`);
    if (task.status === "succeeded") return task;
    if (task.status === "failed" || task.status === "cancelled")
      throw new Error(task.error || `生成任务${task.status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export function mediaFromTask(task: RuntimeTask) {
  const result = task.result || {};
  const values = Array.isArray(result.media)
    ? result.media
    : Array.isArray(result.images)
      ? result.images
      : [];
  return values.filter(
    (item): item is CanvasImageGenerationResult["media"][number] =>
      !!item &&
      typeof item === "object" &&
      typeof (item as { url?: unknown }).url === "string",
  );
}

import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";
import type { CanvasImageReference } from "../engine-contract/contracts.js";
import type { DirectImageBackend } from "../engine-contract/chatgpt-image.js";
import type { Stores } from "../stores/types.js";
import { findChannelConfig, findComfyuiEngineTarget, findEngineChannel, type EngineChannelTarget } from "./engine-channel.js";
import { MUSE_IMAGE_MODEL_RE, resolveCanvasExecutor } from "./executor-registry.js";
import type { WorkflowCatalog } from "../engine-contract/workflow-catalog.js";
import {
  builtinWorkflowName,
  decodeChannelModel,
  findChannelModel,
  resolveConfiguredModelIdentity,
  modelIdentityError,
  modelOptionName,
  resolveWorkflowBindingForModel,
  usesWorkflowExecutor,
  workflowResolutionMessage,
} from "./model-workflow.js";

export type CanvasImageGenerationInput = {
  executionOnly?: boolean;
  projectId?: string;
  nodeId?: string;
  sourceNodeId?: string;
  segmentId?: string;
  maskEdit?: boolean;
  referenceNodeIds?: string[];
  model: string;
  prompt: string;
  references?: CanvasImageReference[];
  loopInputImages?: CanvasImageReference[];
  size?: string;
  /** 影策参考图分辨率档位（1k/2k/4k）；无显式 size 时按 1:1 预设换算成像素。 */
  imageResolution?: "1k" | "2k" | "4k";
  width?: number;
  height?: number;
  quality?: string;
  count?: number;
  runTarget?: "local" | "cloud" | "hybrid";
  imageIds?: string[];
  loopOutput?: CanvasGenerationCommand["loopOutput"];
  params?: Record<string, unknown>;
  clientTaskId?: string;
  resultPolicy?: "replace-active" | "append";
};

/** 影策参考图分辨率档位 → 像素 size（1:1 预设，与 web/src/lib/media-size.ts 同源）。 */
export const IMAGE_RESOLUTION_PIXELS: Record<"1k" | "2k" | "4k", string> = {
  "1k": "1024x1024",
  "2k": "2048x2048",
  "4k": "2880x2880",
};

/** 生图最终像素 size：显式 size > width/height > 档位预设；无任一输入时返回 undefined。 */
export function resolveImageSize(input: Pick<CanvasImageGenerationInput, "size" | "width" | "height" | "imageResolution">): string | undefined {
  if (/^\d+\s*x\s*\d+$/i.test(String(input.size || "").trim())) return String(input.size).replace(/\s/g, "");
  if (input.width && input.height) return `${input.width}x${input.height}`;
  return input.imageResolution ? IMAGE_RESOLUTION_PIXELS[input.imageResolution] : undefined;
}

export type CanvasImageGenerationResult = {
  taskId: string;
  media: Array<{
    url: string;
    imageId?: string;
    storageKey?: string;
    mimeType: string;
    filename?: string;
    bytes?: number;
    width?: number | null;
    height?: number | null;
  }>;
  failure?: Error;
  /** 引擎实际落图 seed（-1 随机哨兵已解开）；写进日志的 params.actualSubmission。 */
  seed?: number;
};

/** Every engine plan includes its resolved channel; obsolete local bindings fail closed. */
export type CanvasImageExecutionPlan = { input: CanvasImageGenerationInput } & (
  | { executor: "engine-image"; engine: EngineChannelTarget; workflow?: never }
  | { executor: "direct-image" | "local-style-transfer"; workflow?: never }
  | { executor: "comfy-workflow"; workflow: string }
);

/** The provider sees one current loop input followed by the generator's fixed references. */
export function executionImageInputs(input: Pick<CanvasImageGenerationInput, "loopInputImages" | "references">): CanvasImageReference[] {
  return [...(input.loopInputImages || []), ...(input.references || [])];
}

export class CanvasImagePlanner {
  constructor(
    private readonly stores: Stores,
    private readonly directImage: DirectImageBackend,
    private readonly workflows: WorkflowCatalog,
  ) {}

  /** Saved node workflow fields are authoritative defaults when a caller omits them. */
  private canvasComfyParams(input: CanvasImageGenerationInput): Record<string, unknown> {
    if (!input.projectId) return {};
    const project = this.stores.projects.get(input.projectId);
    if (!project) return {};
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
    const nodeIds = [input.sourceNodeId, input.nodeId].filter((id): id is string => Boolean(id));
    for (const nodeId of nodeIds) {
      const node = nodes.find((candidate) => String(candidate.id || "") === nodeId);
      const metadata = node?.metadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
      const params = (metadata as Record<string, unknown>).comfyParams;
      if (params && typeof params === "object" && !Array.isArray(params) && Object.keys(params).length) {
        return params as Record<string, unknown>;
      }
    }
    return {};
  }

  plan(input: CanvasImageGenerationInput): CanvasImageExecutionPlan {
    const requestedModel = String(input.model || "").trim();
    const savedChannelId = String(input.params?.channelId || "").trim();
    const selectedModel = !decodeChannelModel(requestedModel) && savedChannelId ? `${savedChannelId}::${requestedModel}` : requestedModel;
    const model = modelOptionName(selectedModel).trim();
    if (!model) throw new Error("画布图片生成缺少模型");
    const aiConfig = this.stores.settings.get("ai.config");
    const identity = resolveConfiguredModelIdentity(aiConfig, selectedModel);
    if (identity.status === "ambiguous" || (identity.status === "missing" && decodeChannelModel(selectedModel))) throw modelIdentityError(selectedModel, identity.status);
    const channelId = decodeChannelModel(selectedModel)?.channelId || (identity.status === "resolved" ? String(identity.channel.id) : undefined);
    const params = {
      ...(input.params || {}),
      ...(channelId ? { channelId } : {}),
    };
    // 分辨率档位（影策 1k/2k/4k）→ 像素 size：优先级 显式 size > width/height > 档位。
    const resolvedSize = MUSE_IMAGE_MODEL_RE.test(model) && /^[1-9]\d*:[1-9]\d*$/.test(String(input.size || "").trim())
      ? String(input.size).trim() : resolveImageSize(input);
    const normalized = {
      ...input,
      ...(resolvedSize ? { size: resolvedSize } : {}),
      model,
      ...(Object.keys(params).length ? { params } : {}),
    };
    // 引擎渠道：这个模型是 media-engine 的模型，执行交给引擎的 /v1/images/generations。
    // 蒙版编辑仍需要画布侧改图，留在本地执行器。
    // comfyui 渠道的模型也交给引擎：画布不再自己跑工作流执行器。
    const engineTarget = findEngineChannel(aiConfig, selectedModel) ?? findComfyuiEngineTarget(aiConfig, selectedModel);
    if (engineTarget && !input.maskEdit) {
      const legacy = resolveWorkflowBindingForModel(aiConfig, selectedModel, executionImageInputs(input).length);
      if (!legacy.ok && legacy.reason === "unsupported") throw new Error(workflowResolutionMessage(legacy));
      return { executor: "engine-image", input: normalized, engine: engineTarget };
    }
    if (input.executionOnly) throw new Error("EXECUTION_ONLY_ROUTE_UNVERIFIED: 请选择支持纯执行的固定引擎工作流");
    if (usesWorkflowExecutor(aiConfig, selectedModel)) {
      const resolved = resolveWorkflowBindingForModel(
        aiConfig,
        selectedModel,
        executionImageInputs(input).length,
      );
      if (!resolved.ok)
        throw new Error(
          `${workflowResolutionMessage(resolved)}（模型=${input.model}）`,
        );
      if (resolved.binding.provider === "runninghub") throw new Error("RunningHub 执行已迁移到执行引擎（comfyui2api），画布不再本地跑云端工作流");
      const planInput = {
        ...normalized,
        params: { ...resolved.params, ...this.canvasComfyParams(input), ...params },
      };
      const workflowConfig = this.workflows.getConfig(resolved.binding.workflow);
      const profileId = workflowConfig?.runningHubProfileId;
      const requestedTarget = input.runTarget ?? workflowConfig?.runTarget ?? "local";
      if (requestedTarget === "cloud" && !profileId) throw new Error("当前本地工作流没有绑定 RunningHub 工作流");
      if (requestedTarget === "cloud") throw new Error("绑定的 RunningHub 工作流档案不存在，请重新绑定");
      const localBusy = requestedTarget === "hybrid" && (
        this.stores.tasks.list({ kind: "workflow", limit: 500 }).some((task) => ["queued", "running"].includes(task.status))
        || this.stores.tasks.list({ kind: "canvas-image", limit: 500 }).some((task) => ["queued", "running"].includes(task.status) && task.executor === "comfy-workflow")
      );
      if (localBusy && profileId) throw new Error("绑定的 RunningHub 工作流档案不存在，请重新绑定");
      return {
        executor: "comfy-workflow",
        input: planInput,
        workflow: resolved.binding.workflow,
      };
    }

    // The Muse2API alias uses the documented direct image API, not the
    // Media2API workflow protocol. Require an explicitly configured channel.
    const configured = findChannelModel(aiConfig, selectedModel);
    const directChannel = findChannelConfig(aiConfig, selectedModel);
    if (MUSE_IMAGE_MODEL_RE.test(model) && configured?.model.capability === "image" && directChannel
        && ["api", "local"].includes(directChannel.kind) && directChannel.apiFormat === "openai" && directChannel.baseUrl) {
      return { executor: "direct-image", input: normalized };
    }
    const executor = resolveCanvasExecutor(
      { mode: "image", model },
      this.directImage.supports(model),
    );
    if (executor === "direct-image") return { executor, input: normalized };
    if (executor === "local-style-transfer") {
      if (executionImageInputs(input).length !== 2)
        throw new Error("风格迁移需要两张图：第一张是要处理的目标图，第二张是风格参考图");
      return { executor, input: normalized };
    }

    const workflow = builtinWorkflowName(model);
    if (executor === "comfy-workflow" && workflow) {
      const savedParams = this.canvasComfyParams(input);
      const workflowInput = Object.keys(savedParams).length
        ? { ...normalized, params: { ...savedParams, ...params } }
        : normalized;
      return { executor, input: workflowInput, workflow };
    }
    throw new Error(`画布图片执行计划不完整：${model}`);
  }
}

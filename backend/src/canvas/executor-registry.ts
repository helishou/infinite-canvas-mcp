export type CanvasExecutorId =
  | "direct-text"
  | "direct-image"
  | "engine-image"
  | "engine-video"
  | "comfy-workflow"
  | "runninghub-workflow"
  | "h3"
  | "local-style-transfer"
  | "plugin";

export type CanvasModelDeclaration = {
  id: string;
  modes: Array<"text" | "image" | "video" | "audio">;
  inputRoles: string[];
  executor: CanvasExecutorId;
  matches?: (model: string, preset?: string) => boolean;
};

export type CanvasExecutionRequest = {
  mode: "text" | "image" | "video" | "audio";
  model?: string;
  preset?: string;
};

/**
 * Muse2API 的网关别名与 Meta 官方版本号（muse-image-1.0 / muse-image-2.0）走同一条
 * 直连生图通道；它们都不是执行引擎的 ComfyUI 工作流模型。
 * 这一处是单一真相源：engine-channel 的排除判定与 HTTP 客户端的路由判定共用它。
 */
export const MUSE_IMAGE_MODEL_RE = /^muse-image(?:-[0-9]+(?:\.[0-9]+)?)?$/i;

const modelRegistry: CanvasModelDeclaration[] = [
  {
    id: "gpt-image-*",
    modes: ["image"],
    inputRoles: ["prompt", "image"],
    executor: "direct-image",
    matches: (model) => /^gpt-image(?:-|$)/i.test(model),
  },
  {
    id: "muse-image",
    modes: ["image"],
    inputRoles: ["prompt", "image"],
    executor: "direct-image",
    matches: (model) => MUSE_IMAGE_MODEL_RE.test(model),
  },
  {
    id: "local-style-transfer",
    modes: ["image"],
    inputRoles: ["image"],
    executor: "local-style-transfer",
    matches: (model) => /^local-style-transfer$/i.test(model),
  },
];

export function registerCanvasModel(declaration: CanvasModelDeclaration) {
  const index = modelRegistry.findIndex((item) => item.id === declaration.id);
  if (index >= 0) modelRegistry[index] = declaration;
  else modelRegistry.push(declaration);
}

/** 统一模型到执行器的唯一分发规则；新增模型只需注册匹配项，不新增 MCP 工具。 */
export function resolveCanvasExecutor(
  request: CanvasExecutionRequest,
  directImageSupports = false,
): CanvasExecutorId {
  const model =
    String(request.model || "")
      .split("::")
      .pop()
      ?.trim() || "";
  const preset = String(request.preset || "").trim();
  for (const declaration of modelRegistry) {
    if (
      !declaration.modes.includes(request.mode) ||
      !declaration.matches?.(model, preset)
    )
      continue;
    if (declaration.executor === "direct-image" && !directImageSupports)
      continue;
    return declaration.executor;
  }
  if (request.mode === "text" && model) return "direct-text";
  if (preset) return "plugin";
  throw new Error(`没有可用的画布执行器：${model || request.mode}`);
}

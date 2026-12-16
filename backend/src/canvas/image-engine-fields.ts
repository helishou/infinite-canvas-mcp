import type { WorkflowField } from "../db.js";
import type { CanvasImageGenerationInput } from "./image-execution-plan.js";
import { modelOptionName } from "./model-workflow.js";

function requestedImageDimensions(input: Pick<CanvasImageGenerationInput, "width" | "height" | "size">) {
  if (Number.isFinite(input.width) && Number.isFinite(input.height) && input.width! > 0 && input.height! > 0) return { width: input.width!, height: input.height! };
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(input.size || "").trim());
  if (!match) return null;
  const width = Number(match[1]), height = Number(match[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

function imageRatioFromText(value: string) {
  const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)(?:\b|\s|$)/.exec(value.trim());
  return match && Number(match[2]) > 0 ? Number(match[1]) / Number(match[2]) : null;
}

export function imageWorkflowFieldValues(
  input: CanvasImageGenerationInput,
  fields: WorkflowField[],
  initialValues: Record<string, unknown>,
) {
  const fieldValues: Record<string, unknown> = { ...initialValues };
  const dimensions = requestedImageDimensions(input);
  const expectedRatio = requestedImageRatio(input);
  for (const field of fields) {
    // Prompt is optional at the workflow level; only mapped prompt fields consume it.
    if (field.type === "text" && (field.isPrompt || field.id.toLowerCase() === "prompt")) {
      fieldValues[field.id] = input.prompt;
    }
    if (field.input === "width" || field.input === "height") {
      const value = field.input === "width" ? dimensions?.width : dimensions?.height;
      if (value && fieldValues[field.id] !== undefined && Number(fieldValues[field.id]) !== value) {
        throw new Error(`工作流字段「${field.name || field.input}」与目标尺寸冲突：已保存 ${fieldValues[field.id]}，目标 ${value}；请先修改工作流参数`);
      }
      if (value && fieldValues[field.id] === undefined) fieldValues[field.id] = value;
    }
    if (field.input === "aspect_ratio" && field.type === "dropdown" && expectedRatio !== null) {
      const explicit = fieldValues[field.id];
      if (explicit !== undefined) {
        const selected = imageRatioFromText(String(explicit));
        if (selected === null || Math.abs(selected - expectedRatio) >= 0.01 || !field.options?.includes(String(explicit))) {
          const mapped = field.options?.find((option) => {
            const ratio = imageRatioFromText(option);
            return ratio !== null && Math.abs(ratio - expectedRatio) < 0.01;
          });
          if (mapped) fieldValues[field.id] = mapped;
        }
      } else {
        const option = field.options?.find((value) => {
          const match = /^(\d+)\s*:\s*(\d+)/.exec(value);
          return match && Math.abs(Number(match[1]) / Number(match[2]) - expectedRatio) < 0.01;
        });
        if (option) fieldValues[field.id] = option;
      }
    }
  }
  return { fieldValues, dimensions, expectedRatio };
}

function requestedImageRatio(input: Pick<CanvasImageGenerationInput, "width" | "height" | "size">) {
  const dimensions = requestedImageDimensions(input);
  const sizeDimensions = requestedImageDimensions({ size: input.size });
  const sizeRatio = sizeDimensions ? sizeDimensions.width / sizeDimensions.height : imageRatioFromText(String(input.size || ""));
  if (input.width && input.height && sizeRatio !== null && Math.abs(input.width / input.height - sizeRatio) >= 0.01) {
    throw new Error(`本轮图片尺寸参数冲突：width/height=${input.width}×${input.height}，size=${input.size}`);
  }
  return dimensions ? dimensions.width / dimensions.height : sizeRatio;
}

/** This bundled Flux2 workflow used Inspire's shared loaders solely as ordinary single-model loaders. */
export function adaptFlux2KleinWorkflow(workflow: Record<string, unknown>, model: string): Record<string, unknown> {
  if (modelOptionName(model) !== "Flux2-Klein") return workflow;
  const result = { ...workflow };
  for (const [id, value] of Object.entries(workflow)) {
    if (!value || typeof value !== "object") continue;
    const node = value as { class_type?: string; inputs?: Record<string, unknown> };
    const inputs = node.inputs || {};
    if (node.class_type === "LoadTextEncoderShared //Inspire") {
      const name = String(inputs.model_name1 || "");
      if (!name || [inputs.model_name2, inputs.model_name3].some((item) => item && item !== "None")) throw new Error("Flux2-Klein 的文本编码器不是单模型配置，无法替换缺失的 Inspire 加载节点");
      result[id] = { ...node, class_type: "CLIPLoader", inputs: { clip_name: name, type: "flux2" } };
    } else if (node.class_type === "LoadDiffusionModelShared //Inspire") {
      const name = String(inputs.model_name || "");
      if (!name) throw new Error("Flux2-Klein 的扩散模型配置缺少模型文件名");
      result[id] = { ...node, class_type: "UNETLoader", inputs: { unet_name: name, weight_dtype: String(inputs.weight_dtype || "default") } };
    }
  }
  return result;
}

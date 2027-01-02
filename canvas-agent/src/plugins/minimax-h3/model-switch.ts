import { findChannelModel } from "../../canvas/model-workflow.js";
import { canonicalH3AspectRatio } from "./runtime-params.js";
import { H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER, dramaVideoResolutionToH3 } from "../../drama/video-resolution.js";

type Obj = Record<string, unknown>;
const record = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const RESOLUTION_TIERS = ["480p", "720p", "900p", "1080p"] as const;

export type H3SetVideoModelUpdate = { segmentId: string; patch: Obj };

/**
 * 为整组 Clip 生成「切换自选视频模型 + 分辨率档位」的批量 update_h3_segment patch。
 * 引擎工作流字段键由画布 ai.config 里的模型登记推导：`<model>::<engineModel>`。
 * 不修改提示词、参考绑定和运行历史；保留其它模型的历史字段配置。
 */
export function buildH3SetVideoModelUpdates(segments: readonly Obj[], aiConfig: unknown, input: Obj): { workflowKey: string; engineModel: string; updates: H3SetVideoModelUpdate[] } {
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (!model) throw new Error("model 必填");
    const found = findChannelModel(aiConfig, model);
    if (!found) throw new Error(`模型「${model}」未在画布设置的渠道中登记`);
    const foundModel = found.model as Record<string, unknown>;
    const engineModel = typeof foundModel.engineModel === "string" && foundModel.engineModel.trim()
        ? foundModel.engineModel.trim()
        : String(foundModel.name || "").trim();
    if (!engineModel) throw new Error(`模型「${model}」缺少可用的引擎工作流名`);
    const workflowKey = `${model}::${engineModel}`;

    const rawTier = input.resolutionTier;
    let tier: string | null | undefined;
    if (rawTier === undefined) tier = undefined;
    else if (rawTier === "default") tier = null;
    else if (typeof rawTier === "string" && (RESOLUTION_TIERS as readonly string[]).includes(rawTier)) tier = rawTier;
    else throw new Error("resolutionTier 仅支持 480p、720p、900p、1080p 或 default");

    if (input.aspectRatio !== undefined && !canonicalH3AspectRatio(input.aspectRatio)) throw new Error("aspectRatio 无效，应为 宽:高（如 16:9）");
    const widthInput = input.width, heightInput = input.height;
    if ((widthInput === undefined) !== (heightInput === undefined)) throw new Error("width 和 height 必须同时指定");
    if (widthInput !== undefined && (!Number.isInteger(widthInput) || !Number.isInteger(heightInput) || (widthInput as number) < 1 || (heightInput as number) < 1)) {
        throw new Error("width 和 height 必须为正整数");
    }
    if (input.megapixels !== undefined && (typeof input.megapixels !== "number" || !Number.isFinite(input.megapixels) || input.megapixels <= 0)) {
        throw new Error("megapixels 必须为正数");
    }

    const wantedIds = Array.isArray(input.segmentIds) && input.segmentIds.length ? input.segmentIds.map(String) : null;
    if (wantedIds) {
        const missing = wantedIds.filter(id => !segments.some(segment => String(segment.id) === id));
        if (missing.length) throw new Error(`找不到片段:${missing.join(",")}`);
    }
    const targets = segments.filter(segment => !wantedIds || wantedIds.includes(String(segment.id)));
    if (!targets.length) throw new Error("没有可切换的片段");

    const updates = targets.map((segment): H3SetVideoModelUpdate => {
        const fields = structuredClone(record(segment.selectedVideoModelFieldValues)) as Obj;
        const modelFields = { ...record(fields[model]) };
        const aspect = canonicalH3AspectRatio(input.aspectRatio) || canonicalH3AspectRatio(segment.aspectRatio) || "16:9";
        let derived: { width: number; height: number; aspectRatio: string; megapixels: number } | undefined;
        if (tier) {
            const resolved = dramaVideoResolutionToH3(tier, aspect);
            if (!resolved) throw new Error(`无法按档位 ${tier} / 画幅 ${aspect} 计算分辨率`);
            const [width, height] = resolved.size.split("x").map(Number);
            derived = { width, height, aspectRatio: resolved.aspectRatio, megapixels: resolved.megapixels };
        }
        if (tier !== undefined) modelFields[H3_WORKFLOW_RESOLUTION_TIER] = tier;
        fields[model] = modelFields;
        const width = widthInput !== undefined ? widthInput as number : derived?.width;
        const height = heightInput !== undefined ? heightInput as number : derived?.height;
        if (width !== undefined && height !== undefined) {
            fields[workflowKey] = { ...record(fields[workflowKey]), width, height, [H3_EXPLICIT_WORKFLOW_SIZE]: true };
        }
        const patch: Obj = { selectedVideoModel: model, selectedVideoModelEnabled: true, selectedVideoModelFieldValues: fields };
        if (derived) {
            patch.aspectRatio = derived.aspectRatio;
            patch.megapixels = input.megapixels ?? derived.megapixels;
        } else {
            if (input.aspectRatio !== undefined) patch.aspectRatio = canonicalH3AspectRatio(input.aspectRatio);
            if (input.megapixels !== undefined) patch.megapixels = input.megapixels;
        }
        const overrides = new Set<string>(Array.isArray(segment.h3ParameterOverrides) ? segment.h3ParameterOverrides.map(String) : []);
        for (const key of ["selectedVideoModel", "selectedVideoModelEnabled", "selectedVideoModelFieldValues", "aspectRatio", "megapixels"]) {
            if (key in patch) overrides.add(key);
        }
        patch.h3ParameterOverrides = [...overrides];
        return { segmentId: String(segment.id), patch };
    });
    return { workflowKey, engineModel, updates };
}

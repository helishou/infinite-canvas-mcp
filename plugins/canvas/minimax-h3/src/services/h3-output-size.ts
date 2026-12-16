import { H3_EXPLICIT_WORKFLOW_SIZE } from "@basketikun/canvas-agent/drama/video-resolution";
import type { CanvasVideoModelField, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { H3_VIDEO_MEGAPIXELS, H3_VIDEO_RATIOS } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { estimateH3Dimensions } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";

export type H3OutputSize = { width: number; height: number };

export function scaleH3ShortEdge(size: H3OutputSize, shortEdge: number): H3OutputSize {
    const scale = Math.round(shortEdge) / Math.min(size.width, size.height);
    return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

const isNumeric = (field?: CanvasVideoModelField) => field?.type === "number" || field?.type === "slider";

export function h3ModelDimensionFields(schema?: CanvasVideoModelSchema) {
    const { width, height } = schema?.presetFieldIds || {};
    const w = schema?.fields.find(field => field.id === (width ?? "width"));
    const h = schema?.fields.find(field => field.id === (height ?? "height"));
    return schema?.supported && schema.kind === "workflow" && w && h && w.id !== h.id && isNumeric(w) && isNumeric(h)
        ? { width: w, height: h }
        : undefined;
}

function modelDimension(value: number, field: CanvasVideoModelField, align: boolean): number | null {
    const min = Number.isFinite(field.min) ? Math.max(1, Number(field.min)) : 1;
    const max = Number.isFinite(field.max) ? Number(field.max) : Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(value) || value < min || value > max) return null;
    const step = Number(field.step);
    if (!Number.isSafeInteger(step) || step < 2) return value;
    const origin = Number.isFinite(field.min) ? Number(field.min) : 0;
    const onGrid = origin + Math.round((value - origin) / step) * step;
    return onGrid >= min && onGrid <= max && (align || value === onGrid) ? onGrid : null;
}

export function resolveH3ModelSize(size: H3OutputSize, fields: NonNullable<ReturnType<typeof h3ModelDimensionFields>>, align: boolean): H3OutputSize | null {
    const width = modelDimension(size.width, fields.width, align);
    const height = modelDimension(size.height, fields.height, align);
    return width && height ? { width, height } : null;
}

/** Discrete workflows may align the same quality tier to different output grids. */
export function resolveH3ModelQuality(size: H3OutputSize, current: H3OutputSize | undefined, aspect: string | null,
    fields: NonNullable<ReturnType<typeof h3ModelDimensionFields>>, kind: "quality" | "ratio" | "exact") {
    const natural = resolveH3ModelSize(size, fields, kind !== "exact");
    if (kind !== "quality" || !current || !aspect) return natural;
    const [width, height] = H3_VIDEO_RATIOS[aspect] || [];
    if (!width || !height) return natural;
    const currentShortEdge = Math.min(current.width, current.height);
    const shortEdge = Math.min(size.width, size.height);
    if (shortEdge === currentShortEdge && natural) return natural;
    const nominal = scaleH3ShortEdge({ width, height }, currentShortEdge);
    // Only undo the small error of a previous latent-grid rounding. A real custom
    // aspect or an unsupported provider tier must still fail validation.
    if (Math.abs(nominal.width - current.width) > 16 || Math.abs(nominal.height - current.height) > 16) return natural;
    // Prefer the nominal ratio at every tier change. Falling back only when a
    // limit is hit lets 864×480 → 1296×720 → 1620×900 accumulate rounding error.
    return resolveH3ModelSize(scaleH3ShortEdge({ width, height }, shortEdge), fields, true) ?? natural;
}

export function resolveH3WorkflowSizes(schemas: Array<CanvasVideoModelSchema | undefined>, size: H3OutputSize,
    current: H3OutputSize | undefined, aspect: string | null, kind: "quality" | "ratio" | "exact") {
    let actual: H3OutputSize | undefined;
    const modelFields: Record<string, Record<string, number | boolean>> = {};
    for (const schema of schemas) {
        const fields = h3ModelDimensionFields(schema);
        if (!fields || !schema?.workflow) return null;
        const accepted = resolveH3ModelQuality(size, current, aspect, fields, kind);
        if (!accepted) return null;
        actual ??= accepted;
        modelFields[`${schema.model}::${schema.workflow}`] = { [fields.width.id]: accepted.width, [fields.height.id]: accepted.height, [H3_EXPLICIT_WORKFLOW_SIZE]: true };
    }
    return actual ? { actual, modelFields } : null;
}

/** The engine receives the first-pass binary MP calculation, including rounding to the 32 px grid. */
export function resolveH3FallbackSize(size: H3OutputSize, aspectRatio: string) {
    const megapixels = size.width * size.height / (1024 * 1024);
    if (megapixels > Math.max(...H3_VIDEO_MEGAPIXELS)) return null;
    const dims = estimateH3Dimensions({ aspectRatio, megapixels });
    return dims && dims.width > 0 && dims.height > 0 ? { aspectRatio, megapixels, width: dims.width, height: dims.height } : null;
}

export function h3ModelMayUseOutputSizeFallback(schema: CanvasVideoModelSchema | undefined, defaultModel: string): boolean {
    return Boolean(schema && schema.model === defaultModel && schema.supported && schema.kind === "workflow"
        && !schema.presetFieldIds?.width && !schema.presetFieldIds?.height
        && !schema.fields.some(field => /(?:size|resolution|清晰度|分辨率|尺寸|宽度|高度|width|height|megapixels|aspect.?ratio|画面比例)/i.test(field.id + " " + field.name)));
}

import type { CanvasVideoModelField, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { H3_VIDEO_MEGAPIXELS } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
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

import { dramaVideoResolutionShortSide, h3TierGridSize, parseVideoPixelSize, type DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import type { EngineModelInfo } from "./engine-client.js";
import type { WorkflowField } from "../db.js";

export function engineVideoFieldIds(info: EngineModelInfo, role: string) {
    const declared = info.standardParams?.roles?.filter(item => item.role === role && item.bound && item.field).map(item => item.field!) || [];
    const fields = (Array.isArray(info.fields) ? info.fields : []).filter(item => item && (item.role === role || item.id === role || item.input === role)).map(item => item.id);
    return [...new Set([...declared, ...fields])];
}

export function engineDimensionFields(info: EngineModelInfo) {
    const numeric = (role: string) => {
        const id = engineVideoFieldIds(info, role)[0];
        return info.fields.find(field => field.id === id && (field.type === "number" || field.type === "slider"));
    };
    const width = numeric("width"), height = numeric("height");
    return width && height && width.id !== height.id ? { width, height } : undefined;
}

function fit(value: number, field: WorkflowField) {
    const origin = field.min ?? 0;
    const step = field.step ?? 1;
    const rounded = step > 1 ? origin + Math.round((value - origin) / step) * step : value;
    return Number.isSafeInteger(rounded) && rounded >= Math.max(1, origin) && rounded <= (field.max ?? Infinity)
        && Math.abs(rounded - value) <= 16 ? rounded : 0;
}

export type EngineTierSize = { width: number; height: number; sizeOption?: { id: string; value: string } };

/** One capability-based mapping used by editing/readback, preflight and wire dispatch.
 * No nearest-tier downgrade: only small alignment errors or an actual matching enum value. */
export function resolveEngineTierSize(info: EngineModelInfo, tier: DramaVideoResolutionTier, aspect: unknown,
        registered?: string[]): EngineTierSize | null {
    if (!Array.isArray(info.fields) || ["image", "text", "audio", "embedding"].includes(info.capability?.toLowerCase() || "")) return null;
    if (registered && !registered.some(item => dramaVideoResolutionShortSide(item) === dramaVideoResolutionShortSide(tier))) return null;
    const wanted = h3TierGridSize(tier, aspect);
    if (!wanted) return null;
    const fields = engineDimensionFields(info);
    if (fields) {
        const width = fit(wanted.width, fields.width), height = fit(wanted.height, fields.height);
        return width && height ? { width, height } : null;
    }
    // Native Tela older descriptors had no fields; its explicit size API has a 32px grid.
    if (info.driver === "tela" && !info.fields.length && wanted.width <= 4096 && wanted.height <= 4096) return wanted;
    const field = info.fields.find(field => field.id === engineVideoFieldIds(info, "size_option")[0] && field.type === "dropdown");
    const options = (field?.options ?? []).flatMap(value => {
        const dims = parseVideoPixelSize(value);
        return dims && Math.abs(dims.width - wanted.width) <= 16 && Math.abs(dims.height - wanted.height) <= 16
            ? [{ ...dims, sizeOption: { id: field!.id, value } }] : [];
    }).sort((a, b) => Math.abs(a.width - wanted.width) + Math.abs(a.height - wanted.height)
        - Math.abs(b.width - wanted.width) - Math.abs(b.height - wanted.height));
    return options[0] ?? null;
}

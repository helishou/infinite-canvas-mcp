import { DRAMA_VIDEO_RESOLUTION_TIERS, dramaVideoResolutionShortSide, h3TierGridSize, parseVideoPixelSize, type DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import type { EngineModelInfo } from "./engine-client.js";
import { canonicalH3AspectRatio } from "./h3-params.js";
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

type Dimensions = { width: number; height: number };
export type EngineTierSize = Dimensions & {
    sizeOption?: { id: string; value: string };
    nativeH3?: { geometryFieldIds: string[]; megapixels: number; firstPassEstimate: Dimensions };
};
function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function pixelPair(width: unknown, height: unknown): Dimensions | null {
    return typeof width === "number" && Number.isSafeInteger(width) && width > 0
        && typeof height === "number" && Number.isSafeInteger(height) && height > 0 ? { width, height } : null;
}

/** Native H3's author-owned size-to-MP formula is not a direct width/height
 * injection. Only explicit plan metadata can attest a supported request;
 * the advertised first-pass size is an estimate, not an archived output. */
function nativeH3TierSize(info: EngineModelInfo, tier: DramaVideoResolutionTier, aspect: unknown, wanted: Dimensions): EngineTierSize | null {
    const contract = record(info.videoSize);
    if (contract.mode !== "native_h3_megapixels" || contract.input !== "size" || !Array.isArray(contract.tiers)
        || !Array.isArray(contract.geometry_field_ids) || !contract.geometry_field_ids.length
        || !contract.geometry_field_ids.every(id => typeof id === "string" && id.trim() && id === id.trim())) return null;
    const ratio = canonicalH3AspectRatio(aspect);
    const matching = contract.tiers.map(record).filter(item => item.tier === tier && item.aspect_ratio === ratio);
    if (matching.length !== 1) return null;
    const entry = matching[0];
    const requested = pixelPair(entry.width, entry.height);
    const firstPassEstimate = pixelPair(entry.estimated_width, entry.estimated_height);
    const megapixels = entry.megapixels;
    if (!requested || !firstPassEstimate || typeof megapixels !== "number" || !Number.isFinite(megapixels) || megapixels <= 0
        || Math.abs(requested.width - wanted.width) > 16 || Math.abs(requested.height - wanted.height) > 16) return null;
    return { ...requested, nativeH3: { geometryFieldIds: [...new Set<string>(contract.geometry_field_ids)], megapixels, firstPassEstimate } };
}

/** Legacy H3 episode requests specify a concrete grid-aligned pixel pair.
 * Recognize exact supported short-edge targets only, not nearest custom sizes.
 * Missing/retracted tiers in a known native model remain distinguishable. */
export function nativeH3RequestTier(info: EngineModelInfo, size: Dimensions | null) {
    if (!size || record(info.videoSize).mode !== "native_h3_megapixels") return null;
    for (const tier of DRAMA_VIDEO_RESOLUTION_TIERS) for (const aspectRatio of ["16:9", "9:16"]) {
        const canonical = h3TierGridSize(tier, aspectRatio);
        if (canonical?.width === size.width && canonical.height === size.height) return { tier, aspectRatio };
    }
    return null;
}

/** One capability-based mapping used by editing/readback, preflight and wire dispatch.
 * No nearest-tier downgrade: only small alignment errors or an actual matching enum value. */
export function resolveEngineTierSize(info: EngineModelInfo, tier: DramaVideoResolutionTier, aspect: unknown,
        registered?: string[]): EngineTierSize | null {
    if (!Array.isArray(info.fields) || ["image", "text", "audio", "embedding"].includes(info.capability?.toLowerCase() || "")) return null;
    if (registered && !registered.some(item => dramaVideoResolutionShortSide(item) === dramaVideoResolutionShortSide(tier))) return null;
    const wanted = h3TierGridSize(tier, aspect);
    if (!wanted) return null;
    if (record(info.videoSize).mode === "native_h3_megapixels") return nativeH3TierSize(info, tier, aspect, wanted);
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

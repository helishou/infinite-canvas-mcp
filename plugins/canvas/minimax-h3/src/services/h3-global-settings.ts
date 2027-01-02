import type { H3Segment } from "../types";
import { compactSegmentStarts, H3_DEFAULT_SELECTED_VIDEO_MODEL } from "../hooks/useH3Segments";
import { readDefaultParams } from "./h3-defaults";
import { H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER } from "@basketikun/canvas-agent/drama/video-resolution";
import { resolveH3Runtime, withH3ParameterEdits } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";

// Null records a cleared field so a later Clip does not inherit its previous value.
export function globalH3Settings(metadata: Record<string, unknown>): Record<string, unknown> {
    const value = metadata.h3GlobalSettings;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type ModelFieldValues = NonNullable<H3Segment["selectedVideoModelFieldValues"]>;

export function effectiveH3VideoModel(segment: H3Segment, metadata: Record<string, unknown>, defaults = readDefaultParams()) {
    const effective = resolveH3Runtime(segment as unknown as Record<string, unknown>, {}, metadata, defaults).params;
    return String(effective.selectedVideoModel || segment.selectedVideoModel || metadata.h3LastSelectedVideoModel || H3_DEFAULT_SELECTED_VIDEO_MODEL).trim();
}

function fieldsForModel(fields: ModelFieldValues, model: string, allowLegacy = false) {
    return Object.fromEntries(Object.entries(fields).filter(([key]) => {
        if (key.startsWith("direct:")) return key === `direct:${model}`;
        const separator = key.lastIndexOf("::");
        return key.slice(0, separator) === model || (allowLegacy && (separator < 0 || key === model));
    }));
}

export function applyH3GlobalSettings(segment: H3Segment, metadata: Record<string, unknown>): H3Segment {
    const settings = globalH3Settings(metadata);
    const patch = Object.fromEntries(Object.entries(settings)
        .filter(([key]) => key !== "motionContextEnabled" && key !== "tailFrameContinuation")
        .map(([key, value]) => [key, value === null ? undefined : value]));
    const fields = patch.selectedVideoModelFieldValues as ModelFieldValues | undefined;
    if (fields) {
        const model = effectiveH3VideoModel({ ...segment, ...patch } as H3Segment, metadata);
        const matching = fieldsForModel(fields, model, true);
        if (Object.keys(matching).length) {
            patch.selectedVideoModelFieldValues = mergeModelSizeFields(segment.selectedVideoModelFieldValues, matching);
            // A new Clip has no model override yet. Persist the model that owns
            // these sizes rather than showing sizes the executor would ignore.
            if (!patch.selectedVideoModel && !segment.selectedVideoModel && metadata.h3LastSelectedVideoModel) {
                patch.selectedVideoModel = model;
                patch.selectedVideoModelEnabled = true;
            }
        } else delete patch.selectedVideoModelFieldValues;
    }
    const firstShotId = segment.storyboardShots?.[0]?.referenceBindingId;
    const firstShotRef = segment.referenceBindings?.find(ref => ref.id === firstShotId);
    const mode = String(segment.taskMode || segment.mode || "").toLowerCase();
    const explicitFirstFrame = (["i2v", "i2va", "fl2v", "fl2va"].includes(mode))
        ? segment.referenceBindings?.some(ref => ref.enabled !== false && !["video", "audio"].includes(String(ref.mediaType || "image"))) === true
        : Boolean(firstShotRef && firstShotRef.enabled !== false && !["video", "audio"].includes(String(firstShotRef.mediaType || "image")) && firstShotRef.role === "storyboard");
    const defaultTailFrame = !explicitFirstFrame && segment.motionContextEnabled !== true;
    return { motionContextEnabled: false, tailFrameContinuation: defaultTailFrame, ...segment, ...withH3ParameterEdits(segment as unknown as Record<string, unknown>, patch) } as H3Segment;
}

export function patchH3GlobalSettings(metadata: Record<string, unknown>, patch: Partial<H3Segment>) {
    return { h3GlobalSettings: { ...globalH3Settings(metadata), ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === undefined ? null : value])) } };
}

function mergeModelSizeFields(base: unknown, sizes: NonNullable<H3Segment["selectedVideoModelFieldValues"]>) {
    const existing = base && typeof base === "object" && !Array.isArray(base) ? base as NonNullable<H3Segment["selectedVideoModelFieldValues"]> : {};
    const next = { ...existing, ...Object.fromEntries(Object.entries(sizes).map(([key, value]) => {
        const scope = key.lastIndexOf("::");
        const prior = existing[key] ?? existing[key.slice(scope + 2)] ?? existing[key.slice(0, scope)];
        return [key, { ...prior, ...value }];
    })) };
    for (const [key, size] of Object.entries(sizes)) {
        if (size[H3_EXPLICIT_WORKFLOW_SIZE] !== true) continue;
        const model = key.slice(0, key.lastIndexOf("::"));
        if (!next[model] || !Object.hasOwn(next[model], H3_WORKFLOW_RESOLUTION_TIER)) continue;
        const fields = { ...next[model] };
        delete fields[H3_WORKFLOW_RESOLUTION_TIER];
        next[model] = fields;
    }
    return next;
}

export function patchAllH3Clips(metadata: Record<string, unknown>, segments: H3Segment[], patch: Partial<H3Segment>, mergeSizeFields = false): Record<string, unknown> & { h3GlobalSettings: Record<string, unknown>; segments: H3Segment[]; h3LastSelectedVideoModel?: string } {
    const sizes = mergeSizeFields ? patch.selectedVideoModelFieldValues : undefined;
    const { h3ParameterOverrides: _overrides, ...atomicPatch } = withH3ParameterEdits({}, sizes ? {
        ...patch, selectedVideoModelFieldValues: mergeModelSizeFields(globalH3Settings(metadata).selectedVideoModelFieldValues, sizes),
    } : patch);
    const selected = segments.find(segment => segment.id === metadata.selectedSegmentId) || segments[0];
    const defaultModel = sizes && selected && !metadata.h3LastSelectedVideoModel ? effectiveH3VideoModel(selected, metadata) : undefined;
    return {
        ...patchH3GlobalSettings(metadata, atomicPatch as Partial<H3Segment>),
        ...(defaultModel ? { h3LastSelectedVideoModel: defaultModel } : {}),
        segments: compactSegmentStarts(segments.map(segment => {
            const saved = segment as unknown as Record<string, unknown>;
            if (!sizes) return { ...segment, ...withH3ParameterEdits(saved, patch) } as H3Segment;
            const model = effectiveH3VideoModel(segment, metadata);
            const matching = fieldsForModel(sizes, model);
            if (!Object.keys(matching).length) return segment;
            const effective = resolveH3Runtime(saved, {}, metadata, readDefaultParams()).params;
            const base = { ...segment.selectedVideoModelFieldValues, ...(effective.selectedVideoModelFieldValues as ModelFieldValues) };
            const modelSelection = effective.selectedVideoModel && effective.selectedVideoModelEnabled ? {} : { selectedVideoModel: model, selectedVideoModelEnabled: true };
            return { ...segment, ...withH3ParameterEdits(saved, { ...patch, ...modelSelection, selectedVideoModelFieldValues: mergeModelSizeFields(base, matching) }) } as H3Segment;
        })),
    };
}

/** Resolve a global boundary edit against formal Clip identities; the final Clip has no outgoing edge. */
export function formalContinuationBoundaryUpdates(segments: H3Segment[], patch: Partial<H3Segment>) {
    const formal = segments.filter(segment => typeof segment.productionClipProjection?.targetId === "string" && Boolean(segment.productionClipProjection.targetId));
    const updated = formal.map(segment => {
        const effective = withH3ParameterEdits(segment as unknown as Record<string, unknown>, patch);
        return {
            segmentId: segment.id,
            tailFrameContinuation: effective.tailFrameContinuation === true,
            motionContextEnabled: effective.motionContextEnabled === true,
            // 必须回带 videoContinuation，否则 patchAllSettings 的边界回写会把它强制归零。
            videoContinuation: effective.videoContinuation === true,
        };
    });
    if (updated.length) updated[updated.length - 1] = { ...updated[updated.length - 1], tailFrameContinuation: false, motionContextEnabled: false, videoContinuation: false };
    return { boundaries: updated.slice(0, -1), projectedValues: updated };
}

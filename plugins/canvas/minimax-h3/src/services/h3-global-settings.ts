import type { H3Segment } from "../types";
import { compactSegmentStarts } from "../hooks/useH3Segments";
import { readDefaultParams } from "./h3-defaults";
import { resolveH3Runtime, withH3ParameterEdits } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";

// Null records a cleared field so a later Clip does not inherit its previous value.
export function globalH3Settings(metadata: Record<string, unknown>): Record<string, unknown> {
    const value = metadata.h3GlobalSettings;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function applyH3GlobalSettings(segment: H3Segment, metadata: Record<string, unknown>): H3Segment {
    const settings = globalH3Settings(metadata);
    const patch = Object.fromEntries(Object.entries(settings)
        .filter(([key]) => key !== "motionContextEnabled" && key !== "tailFrameContinuation")
        .map(([key, value]) => [key, value === null ? undefined : value]));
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
    return { ...existing, ...Object.fromEntries(Object.entries(sizes).map(([key, value]) => {
        const scope = key.lastIndexOf("::");
        const prior = existing[key] ?? existing[key.slice(scope + 2)] ?? existing[key.slice(0, scope)];
        return [key, { ...prior, ...value }];
    })) };
}

export function patchAllH3Clips(metadata: Record<string, unknown>, segments: H3Segment[], patch: Partial<H3Segment>, mergeSizeFields = false): Record<string, unknown> & { h3GlobalSettings: Record<string, unknown>; segments: H3Segment[]; h3LastSelectedVideoModel?: string } {
    const sizes = mergeSizeFields ? patch.selectedVideoModelFieldValues : undefined;
    const applied = (base: unknown) => sizes ? { ...patch, selectedVideoModelFieldValues: mergeModelSizeFields(base, sizes) } : patch;
    const { h3ParameterOverrides: _overrides, ...atomicPatch } = withH3ParameterEdits({}, applied(globalH3Settings(metadata).selectedVideoModelFieldValues));
    return {
        ...patchH3GlobalSettings(metadata, atomicPatch as Partial<H3Segment>),
        segments: compactSegmentStarts(segments.map(segment => {
            const saved = segment as unknown as Record<string, unknown>;
            const effective = sizes ? resolveH3Runtime(saved, {}, metadata, readDefaultParams()).params.selectedVideoModelFieldValues : undefined;
            const base = { ...segment.selectedVideoModelFieldValues, ...(effective as H3Segment["selectedVideoModelFieldValues"]) };
            return { ...segment, ...withH3ParameterEdits(saved, applied(base)) } as H3Segment;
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

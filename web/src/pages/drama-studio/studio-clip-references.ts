import { compileReferenceSubmission, referenceGroupingInputHash } from "@basketikun/canvas-agent/reference-contract";
import type { StudioClipMedia, StudioSegmentState } from "./use-studio-data";

type Row = Record<string, unknown>;

/**
 * The stored Clip array can omit every outfit. Use the compiler's ordered bindings
 * (including disabled and missing rows) and join effective media by binding ID.
 * Never read a take, artifact or another Clip to fill an empty current slot.
 */
export function studioClipReferences(project: Row, segment: Row) {
    const stored: Row[] = Array.isArray(segment.referenceBindings) ? segment.referenceBindings : [];
    // A bound Clip with no current bindings must not fall through to legacy refs/refItems.
    const current = segment.productionClipProjection && !Array.isArray(segment.referenceBindings)
        ? { ...segment, referenceBindings: stored } : segment;
    try {
        // Resolve before dispatch-only scene deduplication. Only the server can compare
        // archive digests and calculate composite sheets for the chosen model.
        const compiled = compileReferenceSubmission(project, current);
        const media = new Map(compiled.references.map(ref => [ref.id, ref]));
        const authoredOrdinals = Object.fromEntries(compiled.references.filter(ref => ref.mediaType === "image").map(ref => [ref.id, ref.ordinal]));
        const referenceBindings: Row[] = compiled.bindings.map(binding => {
            const resolved = media.get(binding.id);
            if (!resolved) return binding;
            return { ...binding, mediaType: resolved.mediaType, storageKey: resolved.storageKey, url: resolved.url,
                sourceNodeId: resolved.sourceNodeId, ordinal: authoredOrdinals[binding.id] };
        });
        // Pre-catalog display-only rows lack stable asset IDs. Do not revive obsolete group snapshots.
        const projectedIds = new Set(referenceBindings.map(binding => String(binding.id || "")).filter(Boolean));
        for (const row of stored) {
            if (!row || row.assetId || row.groupId) continue;
            const id = String(row.id || row.bindingId || "");
            if (id && projectedIds.has(id)) continue;
            if (id) projectedIds.add(id);
            referenceBindings.push(row);
        }
        // The backend can coalesce distinct archived keys with equal digests. While that
        // read is pending, locally coalesce only exact keys using the same compiler.
        const sceneKeys = compiled.references.filter(ref => ref.mediaType === "image" && ref.role === "scene" && ref.usage === "reference")
            .map(ref => ref.storageKey).filter(Boolean);
        const local = new Set(sceneKeys).size < sceneKeys.length
            ? compileReferenceSubmission(project, current, { collapseSceneSlots: true })
            : undefined;
        const localSceneAliases = local?.sceneReferenceAliases;
        const localSceneSubmission = local && localSceneAliases && current.storyboardCompositeEnabled !== true
            ? { aliases: localSceneAliases, ordinals: Object.fromEntries(local.references
                .filter(ref => ref.mediaType === "image").map(ref => [ref.id, ref.ordinal])) }
            : undefined;
        return { referenceBindings, authoredOrdinals, localSceneAliases, localSceneSubmission,
            groupingInputHash: referenceGroupingInputHash(current, compiled.references) };
    } catch {
        // One malformed Clip must not hide the whole board.
        return { referenceBindings: stored };
    }
}

/** 提交预览拖动排序：把 dragId 那条绑定整条移到 overId 当前所在位置（其余条目相对顺序不变）。 */
export function reorderReferenceIds(order: readonly string[], dragId: string, overId: string): string[] | null {
    const from = order.indexOf(dragId);
    const to = order.indexOf(overId);
    if (from < 0 || to < 0 || from === to) return null;
    const next = [...order];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return next;
}

/** Production state and the current canvas can arrive on different refreshes. Never
 * apply a stale grouping: changing a role, frame usage, prompt or sheet switch can
 * invalidate it without changing a single binding ID, image key or ordinal. */
export function matchingSubmissionPlan(clip: StudioClipMedia | undefined, state: StudioSegmentState | undefined) {
    const plan = state?.sceneSubmission;
    if (!plan || !clip?.authoredOrdinals || !clip.referenceBindings) return;
    if (!plan.inputHash || plan.inputHash !== clip.groupingInputHash) return;
    const panels = plan.sheet?.panelIds ?? [];
    const grouped = new Set([...Object.keys(plan.aliases), ...Object.values(plan.aliases), ...panels]);
    const planned = new Set([...Object.keys(plan.ordinals), ...grouped]);
    let ordinal = 0, panel = 0;
    for (const ref of clip.referenceBindings) {
        const id = String(ref.id || "");
        if (!Object.hasOwn(clip.authoredOrdinals, id)) continue;
        if (!planned.delete(id)) return;
        if (grouped.has(id) && !state.references?.some(item =>
            item.assetId === ref.assetId && !!item.storageKey && item.storageKey === ref.storageKey)) return;
        if (Object.hasOwn(plan.aliases, id)) {
            // The compiler retains the first occurrence, never a future image.
            if (planned.has(plan.aliases[id])) return;
            continue;
        }
        if (panels.includes(id)) {
            if (panels[panel++] !== id) return;
            if (panel > 1) continue;
        }
        if (plan.ordinals[id] !== ++ordinal) return;
    }
    if (!planned.size) return plan;
}

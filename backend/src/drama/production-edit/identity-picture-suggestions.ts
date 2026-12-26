import { isSubjectPromptAssembly, resolveSubjectPictureBindingIds, type EpisodeProductionData, type IdentityPictureSuggestion, type IdentityPicturePreview, type ProductionDiagnostic, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { referencePromptEditPatch } from "@basketikun/canvas-agent/reference-contract";
import { currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";
import { rows } from "../clip-storyboard.js";
import { applySegmentReferenceOverrides, clipReferenceOrder } from "../clip-inputs.js";
import { mergeAutoReferenceBindings } from "../auto-reference-bindings.js";
import { productionModeFromH3TaskMode } from "../h3-mode-sync.js";
import { segmentExecutionIndex } from "../segment-execution.js";
import { deriveSegmentReferenceBindings } from "../segment-reference-bindings.js";
import type { CanvasOperation } from "../../canvas/project-ops.js";
import { refreshSource, type EditContext, type Op } from "./contract.js";

type Row = Record<string, any>;

/** The read-only edit preview and commit accept exactly the same operation scope. */
export function identityPictureBatchScopeDiagnostic(ops: readonly ProductionOperation[], hasOtherWrites: boolean): ProductionDiagnostic | undefined {
    if (!ops.some(op => op.type === "apply_director_identity_picture_suggestions") || ops.length === 1 && !hasOtherWrites) return;
    return { code: "IDENTITY_SUGGESTION_MIXED_EDIT", path: "request.ops", message: "身份图片建议已支持批量，请把所需建议放在同一个操作中单独提交", severity: "error" };
}

/** The read and write paths agree on exactly which visible usage may be amended. */
export function identityPictureSuggestion(segmentId: string, shotId: string, usage: Row, usages: Row[], pictureBindingId: string | undefined): IdentityPictureSuggestion | undefined {
    const subjectId = String(usage.subjectId || "");
    const selected = usage.pictureBindingIds;
    if (!pictureBindingId || !subjectId || !Array.isArray(selected) || !selected.length
        || usages.some(other => other !== usage && other.subjectId === subjectId)) return;
    return { segmentId, shotId, subjectId, pictureBindingId, expectedPictureBindingIds: selected.map(String) };
}

export function applyIdentityPictureSuggestions(draft: EpisodeProductionData, op: Op<"apply_director_identity_picture_suggestions">, ctx: EditContext) {
    const director = draft.director;
    if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: 身份图片建议只适用于当前制作稿 v2");
    const shotById = new Map(rows(director.source.shots).map(shot => [String(shot.id), shot]));
    const subjectById = new Map(rows(director.source.subject_registry).map(subject => [String(subject.id), subject]));
    const segmentByShot = new Map<string, Row[]>();
    for (const segment of rows(director.source.segments)) {
        for (const rawShotId of Array.isArray(segment.shot_ids) ? segment.shot_ids : []) {
            const id = String(rawShotId);
            const membership = segmentByShot.get(id) || [];
            membership.push(segment);
            segmentByShot.set(id, membership);
        }
    }
    const projectId = ctx.canvasId();
    const project = projectId ? ctx.db.getCanvasProject(projectId) : null;
    const live = segmentExecutionIndex(project?.nodes, ctx.owner, { targetIds: new Set(op.suggestions.map(item => item.segmentId)) });
    const seen = new Set<string>(), patched = new Map<Row, string[]>();
    for (const [index, request] of op.suggestions.entries()) {
        const { segmentId, shotId, subjectId, pictureBindingId, expectedPictureBindingIds } = request;
        const fail = (code: string, message: string): never => {
            throw Object.assign(new Error(`第 ${index + 1} 项（${shotId} / ${subjectId}）：${message}；本批未写入`), { code });
        };
        const key = JSON.stringify([shotId, subjectId]);
        if (seen.has(key)) fail("IDENTITY_SUGGESTION_DUPLICATE", "同一 Shot 主体不能重复应用");
        seen.add(key);
        const membership = segmentByShot.get(shotId) || [];
        const shot = shotById.get(shotId);
        if (!shot || membership.length !== 1 || membership[0].id !== segmentId || membership[0].locked === true)
            fail("IDENTITY_SUGGESTION_SCOPE_CHANGED", "目标镜头不唯一归属可修改的 Clip，或 Clip 已移动");
        const clip = live.byTarget.get(segmentId)?.clip;
        const mode = productionModeFromH3TaskMode(clip?.taskMode ?? clip?.mode) ?? membership[0].mode;
        if (live.ambiguous.has(segmentId) || mode !== "Ref2VA")
            fail("IDENTITY_SUGGESTION_SCOPE_CHANGED", "本段参考模式已更改或 H3 归属不明确；请回读 readiness");
        const usages = rows(shot?.subject_usages);
        const usage = usages.find(item => item.subjectId === subjectId);
        if (!usage) fail("IDENTITY_SUGGESTION_CHANGED", "主体不再出现在本镜");
        const resolved = resolveSubjectPictureBindingIds(subjectById.get(subjectId), usage);
        const suggestion = identityPictureSuggestion(segmentId, shotId, usage!, usages, resolved.identitySuggestion);
        if (!suggestion || suggestion.pictureBindingId !== pictureBindingId
            || suggestion.expectedPictureBindingIds.length !== expectedPictureBindingIds.length
            || suggestion.expectedPictureBindingIds.some((id, i) => id !== expectedPictureBindingIds[i]))
            fail("IDENTITY_SUGGESTION_CHANGED", "建议已变化、已应用或不再唯一；请回读 readiness");
        patched.set(usage!, [...expectedPictureBindingIds, pictureBindingId]);
    }
    // Validate all rows first, preserving all other usage fields and order.
    for (const [usage, pictureBindingIds] of patched) {
        usage.pictureBindingMode = "explicit";
        usage.pictureBindingIds = pictureBindingIds;
    }
    refreshSource(director);
    director.artifacts = director.artifacts.map(artifact => currentCompilationArtifact(director, artifact)
        ? artifact : { ...artifact, status: "stale" as const });
}

/** Append only the requested formal pictures, leaving the existing H3 prompt,
 * clip styles, other slots and takes under their respective authorities. */
export function syncIdentitySuggestionsToCanvas(draft: EpisodeProductionData, suggestions: IdentityPictureSuggestion[],
    operationId: string, ctx: Pick<EditContext, "canvasId" | "db" | "owner" | "canvasCommits">): IdentityPicturePreview {
    const director = draft.director, projectId = ctx.canvasId();
    const project = projectId ? ctx.db.getCanvasProject(projectId) : null;
    const bindingsByTarget = new Map<string, Set<string>>();
    for (const { segmentId, pictureBindingId } of suggestions) {
        const bindings = bindingsByTarget.get(segmentId) || new Set<string>();
        bindings.add(pictureBindingId);
        bindingsByTarget.set(segmentId, bindings);
    }
    const preview: IdentityPicturePreview = {
        suggestionCount: suggestions.length, shotCount: new Set(suggestions.map(row => row.shotId)).size, targetCount: bindingsByTarget.size,
        updatedCanvasTargetCount: 0, alreadyBoundCanvasTargetCount: 0, sourceOnlyTargetCount: bindingsByTarget.size,
    };
    if (!director || !project || !projectId) return preview;
    const live = segmentExecutionIndex(project.nodes, ctx.owner, { targetIds: new Set(bindingsByTarget.keys()) });
    const ops: CanvasOperation[] = [];
    const source = director.source, shots = rows(source.shots);
    for (const group of draft.clipGroups) {
        const wanted = bindingsByTarget.get(group.id);
        if (!wanted) continue;
        const active = live.byTarget.get(group.id);
        if (!active) continue; // A valid formal Shot can be repaired before its H3 row exists.
        preview.sourceOnlyTargetCount--;
        if (active.nodeId !== group.nodeId || active.segmentId !== group.segmentId)
            throw new Error(`IDENTITY_SUGGESTION_SCOPE_CHANGED: ${group.id} 的 H3 归属已变化，未写入本批建议`);
        const clip = active.clip;
        const incoming = deriveSegmentReferenceBindings(source, director, group.id, group.shotIds, shots).bindings
            .filter(row => wanted.has(row.pictureBindingId) && row.storageKey);
        const allowed = rows(applySegmentReferenceOverrides({ referenceBindings: incoming }, source.segments, group.id).referenceBindings)
            .filter(row => wanted.has(String(row.pictureBindingId)) && row.enabled !== false);
        const existing = rows(clip.referenceBindings);
        const merged = mergeAutoReferenceBindings(existing, allowed);
        for (const id of wanted) {
            const proposed = allowed.find(ref => ref.pictureBindingId === id);
            const stored = merged.filter(ref => ref.pictureBindingId === id);
            if (!proposed || stored.length !== 1 || stored[0].storageKey !== proposed.storageKey || stored[0].enabled === false)
                throw new Error(`IDENTITY_SUGGESTION_REFERENCE_CONFLICT: ${group.id} 的 ${id} 已被排除、禁用或对应不同图片，未写入本批建议`);
        }
        if (JSON.stringify(existing) === JSON.stringify(merged)) { preview.alreadyBoundCanvasTargetCount++; continue; }
        preview.updatedCanvasTargetCount++;
        const order = Array.isArray(clip.referenceOrder) ? clip.referenceOrder.map(String) : existing.map(ref => String(ref.id));
        const patch: Record<string, unknown> = { referenceBindings: merged,
            referenceOrder: clipReferenceOrder(order, merged.map(ref => String(ref.id)), clip.h3CharacterGroups) };
        Object.assign(patch, referencePromptEditPatch(project, clip, { ...clip, ...patch }));
        if (clip.resultStorageKey || clip.result) patch.inputOutdated = true;
        ops.push({ type: "update_h3_segment", nodeId: active.nodeId, segmentId: active.segmentId, patch });
    }
    if (ops.length) ctx.db.applyCanvasProjectOperations(projectId, Number(project.revision), ops, {
        operationId: `${operationId}:identity-pictures`, runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
        source: { kind: "system", clientId: "production:identity-pictures", label: "应用镜头身份图建议" },
    });
    return preview;
}

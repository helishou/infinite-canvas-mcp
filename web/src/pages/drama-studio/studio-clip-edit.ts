import { referencePolicyMediaKey, type clipReferencePolicyBaseline } from "@basketikun/canvas-agent/reference-contract";
import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { sourceReferenceListEdit } from "../../lib/canvas/production-reference-policy";

type Row = Record<string, any>;
export type StudioReferenceEditBase = {
    targetId: string; canvasId: string; nodeId: string; canvasSegmentId: string; revision: number; productionRevision: number;
    stored: Row[]; policy: Row; order: string[];
    referenceBaseline?: ReturnType<typeof clipReferencePolicyBaseline>;
};
export type StudioArchivedPicture = { storageKey: string; url: string; label: string };

export function canEditStudioReference(ref: Row | undefined) {
    return Boolean(ref?.id && ref.storageKey && !ref.groupId && !["storyboard", "keyframe"].includes(ref.role)
        && (!ref.mediaType || ref.mediaType === "image"));
}

type PolicyOp = Extract<ProductionOperation, { type: "set_segment_reference_policy" }>;
type PolicyChange = Pick<PolicyOp, "mode" | "order" | "disabled" | "additions" | "additionsMode" | "excluded">;

/** Every Studio reference gesture addresses the same source + physical Clip seen in the editor.
 * A concurrent prompt draft is independent; never submit a prompt operation with this gesture. */
export function studioReferencePolicyOp(base: StudioReferenceEditBase, change: PolicyChange): PolicyOp {
    return {
        ...change, type: "set_segment_reference_policy", segmentId: base.targetId,
        canvasEdit: { projectId: base.canvasId, nodeId: base.nodeId, segmentId: base.canvasSegmentId, expectedCanvasRevision: base.revision },
        ...(base.referenceBaseline ? { referenceBaseline: base.referenceBaseline } : {}),
    };
}

export function studioAppendPicturesOp(base: StudioReferenceEditBase, pictures: StudioArchivedPicture[]) {
    if (!pictures.length || pictures.some(item => !item.storageKey)) throw new Error("请选择已入库的参考图");
    return studioReferencePolicyOp(base, { additionsMode: "append", additions: pictures.map(item => ({
        id: `binding-${item.storageKey}`, assetId: `asset-${item.storageKey}`, label: item.label,
        role: "other", tags: [], enabled: true, usage: "reference", mediaType: "image",
        storageKey: item.storageKey, url: item.url,
    })) });
}

/** Preserve disabled uses that currently have no projected row (e.g. a missing subject). */
export function studioDisabledReferenceIds(policy: Row | undefined, bindings: ReadonlyArray<{ id: string; groupId?: string; enabled: boolean }>): string[] {
    const hidden = Array.isArray(policy?.disabled) ? policy.disabled.filter((id: unknown): id is string => typeof id === "string" && !!id) : [];
    return [...new Set<string>([...hidden, ...bindings.filter(row => row.id && !row.groupId && !row.enabled).map(row => row.id)])];
}

/** One displayed slot, one transaction. Never reconstruct other slots from thumbnails:
 * they can represent a resolved scene, live group, submission composite or disabled row. */
export function studioReferenceSlotOp(base: StudioReferenceEditBase, id: string, picture?: StudioArchivedPicture): PolicyOp {
    const matches = base.stored.filter(ref => ref.id === id);
    if (matches.length !== 1 || !canEditStudioReference(matches[0])) throw new Error("无法确认这张参考图的原始绑定，请刷新后重新选择");
    const original = matches[0];
    if (base.stored.some(row => row !== original && referencePolicyMediaKey(row) === referencePolicyMediaKey(original)))
        throw new Error("同一图片用途被多个槽位共用，无法只改这一项。请先在画布核对各槽位的用途。");
    if (picture && (!picture.storageKey || picture.storageKey === original.storageKey)) throw new Error("请选择另一张已入库的图片");
    let replacement: Row[] = [];
    if (picture) {
        const { sourceNodeId, pictureBindingId, resultSelectionPolicy, mimeType, ...context } = original;
        replacement = [{ ...context, mediaBinding: "fixed_archive", mediaType: "image",
            assetId: "fixed-archive:" + picture.storageKey, storageKey: picture.storageKey, url: picture.url, label: picture.label }];
    }
    if (replacement.length && (base.policy.additions || []).some((row: Row) => row.id !== id && referencePolicyMediaKey(row) === referencePolicyMediaKey(replacement[0])))
        throw new Error("另一参考槽位已使用这张图片和相同用途，请选择其他图片");
    return studioReferencePolicyOp(base, {
        mode: "manual", order: picture ? base.order : base.order.filter(item => item !== id),
        ...sourceReferenceListEdit({ referenceBindings: base.stored }, base.policy, replacement, [original]),
    });
}

/** An empty or malformed read is not proof of removal. The receipt must contain both the
 * retired use and the new slot policy for this exact Clip. */
export function confirmedStudioSlot(receipt: Row | undefined, base: StudioReferenceEditBase, id: string, picture?: StudioArchivedPicture) {
    const segments = receipt?.draft?.director?.source?.segments;
    const policy = Array.isArray(segments) && segments.find((row: Row) => row.id === base.targetId)?.referenceOverrides;
    const prior = base.stored.find(row => row.id === id);
    if (!prior || !policy || policy.mode !== "manual" || !Array.isArray(policy.order) || !Array.isArray(policy.excluded)
        || !policy.excluded.some((row: Row) => referencePolicyMediaKey(row) === referencePolicyMediaKey(prior))) return false;
    const additions = Array.isArray(policy.additions) ? policy.additions : [];
    return picture ? policy.order.includes(id) && additions.some((r: Row) => r.id === id && r.storageKey === picture.storageKey && r.mediaBinding === "fixed_archive")
        : !policy.order.includes(id) && !additions.some((r: Row) => r.id === id);
}

/** Keep actionable diagnostic detail (Picture number/subject/Shot) rather than the HTTP route. */
export function studioEditFailure(error: unknown): string {
    const e = error as { status?: number; message?: string; details?: { error?: unknown; code?: unknown; diagnostics?: Array<{ message?: unknown }> } } | null;
    const diagnostics = Array.isArray(e?.details?.diagnostics) ? e.details.diagnostics : [];
    const explanation = [...new Set(diagnostics.flatMap(item => typeof item?.message === "string" && item.message ? [item.message] : []))].join("；")
        || (typeof e?.details?.error === "string" && e.details.error) || e?.message || String(error);
    if (e?.status === 409 || /CLIP_CANVAS_REVISION_CHANGED|REVISION_CONFLICT/.test(explanation))
        return explanation + "。请核对本段的最新内容，再决定是否重新提交。";
    if (e?.status === 0 || (e?.status ?? 0) >= 500)
        return "暂未确认保存结果，请先刷新核对本段，再决定是否重试。" + explanation;
    return explanation;
}

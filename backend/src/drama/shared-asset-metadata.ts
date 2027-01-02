import { hasLockedCharacterPortrait } from "./character-portrait-authority.js";

/**
 * 资产库 ↔ 共享画布节点的元数据对账。
 *
 * 权威划分：**图片媒体**以共享画布节点为准（adopt/propagate 已实现）；
 * **名称/描述/造型提示词**这类文本字段两边都会改，必须能双向对齐：
 * - 制作稿改过（draft 与上次对齐值不同）→ 推到共享节点；
 * - 共享节点改过（节点值与该集当前值不同，且该集没改过）→ 拉回制作稿。
 * 判断「谁改过」沿用画布投影同一套思路：拿基线快照比对，不靠时间戳猜。
 */
const textOf = (value: unknown): string => String(value ?? "").trim();

export type SharedAssetMetadata = { title: string; description: string; prompt: string };

export function sharedNodeMetadata(node: Record<string, any> | undefined): SharedAssetMetadata {
    const metadata = (node?.metadata || {}) as Record<string, any>;
    return {
        title: textOf(node?.title ?? metadata.asset_name),
        description: textOf(metadata.description ?? metadata.asset_description),
        prompt: textOf(metadata.prompt ?? metadata.asset_prompt),
    };
}

export function draftAssetMetadata(plan: Record<string, any> | undefined): SharedAssetMetadata {
    return {
        title: textOf(plan?.asset_name ?? plan?.name),
        description: textOf(plan?.description),
        prompt: textOf(plan?.prompt),
    };
}

export type SharedAssetMetadataDiff = {
    /** 制作稿比共享节点新：需要推到共享节点。 */
    push: Partial<SharedAssetMetadata>;
    /** 共享节点比制作稿新：需要拉回制作稿。 */
    pull: Partial<SharedAssetMetadata>;
    conflict: boolean;
};

/**
 * `baseline` 是该集上一次与共享节点对齐时的快照（`plan.sharedMetadataSnapshot`）。
 * 有基线时才能区分「谁改的」；没有基线时按「制作稿优先」只推不拉，避免把用户刚改的名字盖掉。
 */
export function diffSharedAssetMetadata(
    plan: Record<string, any> | undefined,
    node: Record<string, any> | undefined,
    baseline?: Partial<SharedAssetMetadata> | null,
    protectConfirmedPortrait = false,
): SharedAssetMetadataDiff {
    const draft = draftAssetMetadata(plan), shared = sharedNodeMetadata(node);
    const push: Partial<SharedAssetMetadata> = {}, pull: Partial<SharedAssetMetadata> = {};
    let conflict = false;
    for (const field of ["title", "description", "prompt"] as const) {
        if (draft[field] === shared[field]) continue;
        // An episode draft is not authorised to replace the design prose for a
        // confirmed shared portrait. Preserve the draft text as historical context;
        // only explicit edits through the shared node remain authoritative.
        if (field !== "title" && (protectConfirmedPortrait || hasLockedCharacterPortrait(node))) continue;
        if (!baseline) { if (draft[field]) push[field] = draft[field]; continue; }
        const wasDraft = textOf(baseline[field]) === draft[field];
        const wasShared = textOf(baseline[field]) === shared[field];
        if (!wasDraft && !wasShared) { conflict = true; continue; }
        if (!wasDraft && draft[field]) push[field] = draft[field];
        else if (!wasShared && shared[field]) pull[field] = shared[field];
    }
    return { push, pull, conflict };
}

/** 推到共享节点的节点补丁；返回 undefined 表示无需改动。 */
export function sharedNodeMetadataPatch(diff: SharedAssetMetadataDiff): { title?: string; metadata: Record<string, string> } | undefined {
    if (!Object.keys(diff.push).length) return undefined;
    const metadata: Record<string, string> = {};
    if (diff.push.description !== undefined) metadata.description = diff.push.description;
    if (diff.push.prompt !== undefined) metadata.prompt = diff.push.prompt;
    return { ...(diff.push.title !== undefined ? { title: diff.push.title } : {}), metadata };
}

/** 拉回制作稿的资产计划补丁；返回 undefined 表示无需改动。 */
export function draftAssetMetadataPatch(diff: SharedAssetMetadataDiff): Record<string, string> | undefined {
    if (!Object.keys(diff.pull).length) return undefined;
    const patch: Record<string, string> = {};
    if (diff.pull.title !== undefined) patch.asset_name = diff.pull.title;
    if (diff.pull.description !== undefined) patch.description = diff.pull.description;
    if (diff.pull.prompt !== undefined) patch.prompt = diff.pull.prompt;
    return Object.keys(patch).length ? patch : undefined;
}

/** 对齐后写入基线的快照值（合并后取共享节点值，两边此时应一致）。 */
export function alignedMetadataSnapshot(plan: Record<string, any> | undefined, node: Record<string, any> | undefined, diff: SharedAssetMetadataDiff): SharedAssetMetadata {
    const draft = draftAssetMetadata(plan), shared = sharedNodeMetadata(node);
    return {
        title: diff.pull.title ?? (diff.push.title ?? (draft.title || shared.title)),
        description: diff.pull.description ?? (diff.push.description ?? (draft.description || shared.description)),
        prompt: diff.pull.prompt ?? (diff.push.prompt ?? (draft.prompt || shared.prompt)),
    };
}

/**
 * Audit authority is deliberately separate from the historical push helper.
 * Canonical typed character/scene/prop descriptions are what the shared
 * projection actually exposes. A legacy generic field can lag behind them.
 * A missing per-field baseline is not evidence that either side was edited.
 */
type MetadataDisposition = "formatting_only" | "display_projection_only" | "protected" | "draft_changed" | "shared_changed" | "both_changed" | "unproven" | "clear_review_required";
type MetadataField = keyof SharedAssetMetadata;
export type SharedMetadataFinding = {
    field: MetadataField;
    disposition: MetadataDisposition;
    /** Returned separately from the compact summary by the caller when requested. */
    draft: string;
    shared: string;
    baseline?: string;
    projected?: string;
};

export function diagnoseSharedAssetMetadata(
    plan: Record<string, any>,
    node: Record<string, any>,
    baseline?: Partial<SharedAssetMetadata> | null,
    protectConfirmedPortrait = false,
) {
    const kind = node.type;
    const metadata = node.metadata || {};
    // Match the typed source fields used in shared owner propagation. The
    // writer's historical generic fallback remains unchanged.
    const typed = (suffix: string) => typeof metadata[kind + suffix] === "string" ? metadata[kind + suffix] as string : undefined;
    const rawDraft = { title: plan.asset_name ?? plan.name, description: plan.description, prompt: plan.prompt };
    const genericShared = { title: node.title ?? metadata.asset_name, description: metadata.description ?? metadata.asset_description, prompt: metadata.prompt ?? metadata.asset_prompt };
    const rawShared = { ...genericShared, title: typed("Name") ?? genericShared.title, description: typed("Description") ?? genericShared.description };
    const normalize = (v: unknown) => textOf(v).replace(/\r\n/g, "\n");
    const differences: SharedMetadataFinding[] = [];
    for (const field of ["title", "description", "prompt"] as const) {
        const draft = normalize(rawDraft[field]), shared = normalize(rawShared[field]), projected = normalize(genericShared[field]);
        const base = baseline && Object.hasOwn(baseline, field) && typeof baseline[field] === "string" ? normalize(baseline[field]) : undefined;
        if (draft === shared) {
            if (projected !== shared && rawShared[field] !== genericShared[field]) differences.push({field,disposition:"display_projection_only",draft,shared,projected});
            else if (String(rawDraft[field] ?? "") !== String(rawShared[field] ?? "")) differences.push({field,disposition:"formatting_only",draft,shared});
            continue;
        }
        let disposition: MetadataDisposition;
        if (field !== "title" && (protectConfirmedPortrait || hasLockedCharacterPortrait(node))) disposition = "protected";
        else if (base === undefined) disposition = "unproven";
        else if (draft !== base && shared !== base) disposition = "both_changed";
        else if (!draft || !shared) disposition = "clear_review_required";
        else disposition = draft !== base ? "draft_changed" : "shared_changed";
        differences.push({field,disposition,draft,shared,...(base===undefined?{}:{baseline:base}),...(projected===shared?{}:{projected})});
    }
    const requiresReview = differences.some(row => !["formatting_only","display_projection_only","protected"].includes(row.disposition));
    return { differences, requiresReview };
}

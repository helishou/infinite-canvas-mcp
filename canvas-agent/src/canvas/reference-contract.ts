import { savedReferencePromptIssues } from "./reference-prompt-edit.js";
export { referencePromptEditPatch, referencePromptCorrectionPatch, REFERENCE_PROMPT_IDENTITY_ISSUE, type ReferencePromptBaseline } from "./reference-prompt-edit.js";
export { ensurePictureTagsForBindings, withoutGeneratedLegend } from "./picture-legend.js";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { canonicalProduction } from "../drama/production-canonical.js";
import { authoredShotOutfitDirectives, outfitSubjectOrdinals, isOutfitCharacterReference } from "./outfit-subject-scope.js";
import { h3OutfitMediaKey } from "./character-image-selection.js";
import { validateH3CharacterGroups, type CharacterGroupValidationIssue } from "./character-reference-contract.js";
export { authoredPromptForWrite, authoredReferenceIssues } from "./reference-authoring.js";
export { mapH3PromptOutsideDialogue, noDialogue } from "./h3-subject-map.js";
export { productionImageInput, type ProductionImageInput, type ProductionImageReference } from "./production-image-input.js";
export { characterImageKey, resolveCharacterImageKeys, characterReferenceUpdates, h3CharacterSourceFromNode, syncH3CharacterGroupSource, type CharacterImageSelection, type H3CharacterSource } from "./character-image-selection.js";

import { applyReferenceOrder, orderReferencesForSubmission, remapPictureTags } from "./storyboard-reference-order.js";
import { createH3SubjectMap, mapH3PromptOutsideDialogue, noDialogue, resolveH3AuthoredReferences, subjectDefinitionsPattern, type H3SubmissionSubject } from "./h3-subject-map.js";
import { buildLabelMap, labelMapHash, validateReferenceIdentity, type ReferenceLabelMap } from "./reference-identity.js";

export const REFERENCE_ROLES = [
    "character_identity", "character_turnaround", "scene", "blocking", "storyboard",
    "keyframe", "motion_reference", "audio_reference", "character_voice", "style",
    "palette", "prop", "other",
] as const;

export type ReferenceRole = (typeof REFERENCE_ROLES)[number];
export type ReferenceMediaType = "image" | "video" | "audio";
export type ReferenceUsage = "reference" | "first_frame" | "last_frame";
export type ReferenceRetention = "fully_preserved" | "partially_preserved" | "attribute_transfer" | "weak_reference";
export type NodeImageSelectionPolicy = { mode: "node_selection" } | { mode: "latest_success" } | { mode: "selected_result"; resultId: string };

export type ProjectReferenceAsset = {
    id: string;
    label: string;
    mediaType: ReferenceMediaType;
    role: ReferenceRole;
    tags: string[];
    url?: string;
    storageKey?: string;
    mimeType?: string;
    sourceNodeId?: string;
    subjectId?: string;
    analysis?: { summary?: string; suggestedRole?: ReferenceRole; suggestedTags?: string[]; model?: string; updatedAt?: string };
    createdAt?: string;
    updatedAt?: string;
};

/**
 * Clip 只保存对项目参考资产的稳定绑定。媒体字段是离线展示快照；提交时优先使用
 * project.referenceCatalog 中同 assetId 的资产，避免 UI 和 MCP 各自拼一套输入。
 */
export type ReferenceBinding = {
    id: string;
    assetId: string;
    label: string;
    role: ReferenceRole;
    tags: string[];
    enabled: boolean;
    usage: ReferenceUsage;
    retentionLevel?: ReferenceRetention;
    subjectId?: string;
    storyboardSubjectIds?: string[];
    mediaType?: ReferenceMediaType;
    url?: string;
    storageKey?: string;
    mimeType?: string;
    sourceNodeId?: string;
    /** Stable link to the formal Subject picture binding that produced this H3 reference. */
    pictureBindingId?: string;
    /** Formal Subject picture purposes, preserved independently of the generic H3 role. */
    picturePurpose?: string[];
    groupId?: string;
    outfitId?: string;
    resultSelectionPolicy?: NodeImageSelectionPolicy;
    /** A manually chosen archive is immutable even if its original canvas node or catalog cover changes. */
    mediaBinding?: "fixed_archive";
};

export type ReferenceIssue = CharacterGroupValidationIssue;
export type CompiledReference = ReferenceBinding & { mediaType: ReferenceMediaType; ordinal: number; token: string };
export type ReferenceCompilation = {
    semanticPrompt: string;
    authoredReferencePrompt?: string;
    subjectMap: H3SubmissionSubject[];
    compiledPrompt: string;
    bindings: ReferenceBinding[];
    references: CompiledReference[];
    issues: ReferenceIssue[];
    migratedLegacyRefs: boolean;
    /** 逻辑编号 → 稳定身份。可选以保持历史调用方与 fixture 兼容；编译期始终产出。 */
    labelMap?: ReferenceLabelMap;
    labelMapHash?: string;
    /** Editor binding IDs coalesced into a canonical submitted scene binding. */
    sceneReferenceAliases?: Readonly<Record<string, string>>;
    sceneAuthoredOrdinals?: Readonly<Record<string, number>>;
    /** Present only for old unbound prose numbered against its raw pre-storyboard binding array. */
    legacyPromptPictureOrdinals?: Readonly<Record<string, number>>;
};

export function normalizeReferenceRole(value: unknown, fallback: ReferenceRole = "other"): ReferenceRole {
    if (value === "identity" || value === "character") return "character_identity";
    return REFERENCE_ROLES.includes(value as ReferenceRole) ? value as ReferenceRole : fallback;
}

export function inferReferenceRole(value: { name?: unknown; label?: unknown; role?: unknown; type?: unknown; mimeType?: unknown }): ReferenceRole {
    const explicit = normalizeReferenceRole(value.role, "other");
    if (explicit !== "other") return explicit;
    const text = `${String(value.name || value.label || "")} ${String(value.type || "")} ${String(value.mimeType || "")}`.toLowerCase();
    if (/色卡|调色|palette|color card/.test(text)) return "palette";
    if (/站位|轴线|blocking|position/.test(text)) return "blocking";
    if (/四视图|三视图|turnaround|character sheet/.test(text)) return "character_turnaround";
    if (/人物|角色|定妆|形象|identity|portrait/.test(text)) return "character_identity";
    if (/分镜|关键帧|storyboard|shot|frame/.test(text)) return "storyboard";
    if (/场景|环境|scene|room|interior|exterior/.test(text)) return "scene";
    if (/动作|运动|motion/.test(text)) return "motion_reference";
    if (/声线|配音|voice/.test(text)) return "character_voice";
    if (/音频|音乐|audio|music|sound/.test(text)) return "audio_reference";
    if (/风格|style|look/.test(text)) return "style";
    if (/道具|prop|ticket|phone/.test(text)) return "prop";
    return "other";
}

export function inferReferenceMediaType(value: { mediaType?: unknown; type?: unknown; kind?: unknown; mimeType?: unknown; url?: unknown; name?: unknown; storageKey?: unknown }): ReferenceMediaType {
    const storageType = /^(image|video|audio):/i.exec(String(value.storageKey || ""))?.[1]?.toLowerCase();
    if (storageType === "video" || storageType === "audio" || storageType === "image") return storageType;
    const explicit = String(value.mediaType || value.type || value.kind || "").toLowerCase();
    if (explicit.includes("video")) return "video";
    if (explicit.includes("audio")) return "audio";
    const text = `${String(value.mimeType || "")} ${String(value.url || "")} ${String(value.name || "")}`.toLowerCase();
    if (/video|\.(mp4|webm|mov)(?:$|\?)/.test(text)) return "video";
    if (/audio|\.(mp3|wav|m4a|flac)(?:$|\?)/.test(text)) return "audio";
    return "image";
}

/** Physical media identity. Shared bytes alone do not identify an authored Picture slot. */
export function referenceSlotKey(value: {
    mediaType?: unknown; type?: unknown; kind?: unknown;
    storageKey?: unknown; url?: unknown; mimeType?: unknown; name?: unknown;
}): string | undefined {
    const media = String(value.storageKey || "").trim() || String(value.url || "").trim();
    if (!media) return undefined;
    return `${inferReferenceMediaType(value)}\u0000${media}`;
}

export function stableReferenceId(prefix: "asset" | "binding", value: string, index = 0) {
    let hash = 2166136261;
    for (const char of `${value}:${index}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return `${prefix}-${(hash >>> 0).toString(36)}`;
}

/**
 * 正式 Subject 图片绑定的 entity 基础身份：去掉角色组造型 / 选图等派生限定后缀，回到
 * `picture:<subjectId>:<enc(projectId)>:<enc(entityNodeId)>`。
 *
 * 正式 id 由 backend/shared-subject-picture、production-edit/segments、entity-nodes、
 * subjects 与 web 同一套规则生成：基础段固定 4 段，之后可接派生限定后缀——
 *   `:outfit:<enc(outfitKey)>` 角色组造型展开（shared-subject-picture）；
 *   `:look:<enc(imageKey)>`     指定选图（production-edit/segments）；
 *   旧版裸 `:<enc(storageKey)>` 单图绑定（web director-panel）。
 * project/node 与限定值都经 encodeURIComponent（冒号变 %3A，不含字面 `:`），subjectId
 * 为无冒号的 SUB slug，因此前 4 段就是基础身份，其后的限定段整体剥离（含可能的叠加后缀）。
 * 无法解析为正式 picture id 时返回 undefined，调用方退回严格相等，不做猜测性合并。
 */
export function formalPictureBindingBase(pictureBindingId: unknown): string | undefined {
    const id = String(pictureBindingId || "").trim();
    if (!id.startsWith("picture:")) return undefined;
    const parts = id.split(":");
    if (parts.length < 4 || !parts[1] || !parts[2] || !parts[3]) return undefined;
    return parts.slice(0, 4).join(":");
}

/**
 * 两个 pictureBindingId 是否指向同一个正式 owner（同 subject/project/entity 基础前缀），
 * 允许一方是 entity 基础 id、另一方仅多了 `:outfit:`/`:look:` 等派生限定后缀。
 *
 * 保守边界：任一 id 为空/无法解析、或基础前缀不同（不同 subject、project 或 entityNodeId
 * ——即不同正式 owner 合法共用同一媒体文件 / 多人合影）时返回 false；调用方原有的严格相等
 * 短路与 subjectId 闸门继续生效，避免把合法共用同一 storageKey 的多条正式图片误并成一条。
 */
export function sameFormalPictureBindingId(a: unknown, b: unknown): boolean {
    const idA = String(a || "").trim();
    const idB = String(b || "").trim();
    if (!idA || !idB) return false;
    if (idA === idB) return true;
    const baseA = formalPictureBindingBase(idA);
    const baseB = formalPictureBindingBase(idB);
    return Boolean(baseA && baseB && baseA === baseB);
}

/** Only an unambiguous group projection can absorb an independent legacy snapshot.
 * Scene, prop, frame and explicit archive/selection bindings keep their own slots
 * even when they use the exact same image as the actor's face or wardrobe. */
export function findCharacterGroupTwin<T extends Record<string, unknown>>(row: Record<string, unknown>, groups: readonly T[]): T | undefined {
    if (row.groupId || row.enabled === false || (row.usage && row.usage !== "reference") || row.mediaBinding) return;
    const selection = recordOf(row.resultSelectionPolicy);
    const media = referenceSlotKey(row);
    if (!media) return;
    const role = inferReferenceRole(row);
    if (!["character_identity", "character_turnaround", "character_voice", "other"].includes(role)) return;
    const candidates = groups.filter(candidate => {
        if (!candidate.groupId || candidate.enabled === false || (candidate.usage && candidate.usage !== "reference")
            || referenceSlotKey(candidate) !== media || (row.subjectId && row.subjectId !== candidate.subjectId)) return false;
        // Do not replace a historical selection on the strength of a stale storageKey snapshot.
        if (selection.mode === "selected_result" && selection.resultId !== candidate.storageKey
            && selection.resultId !== `${candidate.sourceNodeId}:character-image:${candidate.storageKey}`) return false;
        if (role === "other" && !row.pictureBindingId && !row.subjectId &&
            !(row.sourceNodeId && row.sourceNodeId === candidate.sourceNodeId)) return false;
        if (row.pictureBindingId && candidate.pictureBindingId && !sameFormalPictureBindingId(row.pictureBindingId, candidate.pictureBindingId)) return false;
        return !row.retentionLevel || row.retentionLevel === candidate.retentionLevel;
    });
    return candidates.length === 1 ? candidates[0] : undefined;
}

export function referenceCatalogOf(project: Record<string, unknown>): ProjectReferenceAsset[] {
    return Array.isArray(project.referenceCatalog) ? project.referenceCatalog.map(normalizeAsset).filter(Boolean) as ProjectReferenceAsset[] : [];
}

export function referenceBindingsOf(segment: Record<string, unknown>): { bindings: ReferenceBinding[]; migratedLegacyRefs: boolean } {
    if (Array.isArray(segment.referenceBindings)) {
        return { bindings: segment.referenceBindings.map(normalizeBinding).filter(Boolean) as ReferenceBinding[], migratedLegacyRefs: false };
    }
    const refsRecord = recordOf(segment.refs);
    const buckets = ["image", "video", "audio"].flatMap((type) => {
        const value = refsRecord[type];
        return (Array.isArray(value) ? value : value ? [value] : []).map((item) => ({ ...recordOf(item), type }));
    });
    const refs = Array.isArray(segment.refItems) && segment.refItems.length ? segment.refItems : buckets;
    const bindings = refs.map((raw, index) => {
        const ref = recordOf(raw);
        const mediaType = inferReferenceMediaType(ref);
        const identity = String(ref.storageKey || ref.url || ref.nodeId || ref.name || index);
        const role = inferReferenceRole(ref);
        return normalizeBinding({
            id: String(ref.bindingId || stableReferenceId("binding", identity, index)),
            assetId: String(ref.assetId || stableReferenceId("asset", identity)),
            label: String(ref.name || `参考 ${index + 1}`), role, tags: Array.isArray(ref.tags) ? ref.tags : [], enabled: ref.enabled !== false,
            usage: ref.usage || "reference", retentionLevel: ref.retentionLevel, subjectId: ref.subjectId, storyboardSubjectIds: Array.isArray(ref.storyboardSubjectIds) ? ref.storyboardSubjectIds.map(String) : undefined, mediaType, url: ref.url, storageKey: ref.storageKey,
            mimeType: ref.mimeType, sourceNodeId: ref.nodeId,
        });
    }).filter(Boolean) as ReferenceBinding[];
    return { bindings, migratedLegacyRefs: bindings.length > 0 };
}

/**
 * 角色组的参考绑定是 `h3CharacterGroups` 的派生视图，不是独立数据。
 *
 * 历史实现把派生副本写进 segment.referenceBindings，任何整组替换 bindings 的工具都必须
 * 手工重建它们，否则预检报 character_group_binding_count / character_group_binding_source_mismatch。
 * 现在改成：编译器每次从角色组本体现场派生，写入端只负责把 h3CharacterGroups 改对。
 * 存量 segment 里已有的派生行保留作为 UI 可读快照，但不再参与正确性判断。
 */
export function characterGroupBindings(group: Record<string, unknown>): ReferenceBinding[] {
    const groupId = String(group.id || "");
    const characterNodeId = String(group.characterNodeId || "").trim();
    const characterName = String(group.characterName || "角色");
    const subjectId = String(group.subjectId || "").trim() || characterNodeId;
    if (!groupId || !characterNodeId || !subjectId) return [];
    const outfitRows = group.outfitEnabled !== false && Array.isArray(group.outfits) ? group.outfits : [];
    const refs: ReferenceBinding[] = outfitRows.filter((row) => recordOf(row).enabled !== false).map((row, index) => {
        const outfit = recordOf(row);
        const outfitKey = String(outfit.id || "");
        const url = String(outfit.url || "");
        const key = String(outfit.storageKey || url);
        if (!outfitKey || !key) return null;
        return {
            id: stableReferenceId("binding", `${groupId}:${outfitKey}`, index),
            assetId: stableReferenceId("asset", `${characterNodeId}:${key}`),
            label: `${characterName} · ${String(outfit.name || "outfit")}`,
            role: inferReferenceRole(outfit),
            tags: ["character-group", String(outfit.role || "character_turnaround"), ...(Array.isArray(outfit.picturePurpose) ? outfit.picturePurpose.map(String) : [])],
            ...(Array.isArray(outfit.picturePurpose) && outfit.picturePurpose.length ? { picturePurpose: outfit.picturePurpose.map(String) } : {}),
            ...(typeof outfit.pictureBindingId === "string" && outfit.pictureBindingId ? { pictureBindingId: outfit.pictureBindingId } : {}),
            enabled: true,
            usage: "reference",
            subjectId,
            mediaType: "image",
            url,
            storageKey: String(outfit.storageKey || "") || undefined,
            mimeType: String(outfit.mimeType || "") || undefined,
            sourceNodeId: characterNodeId,
            groupId,
            outfitId: outfitKey,
        } as ReferenceBinding;
    }).filter(Boolean) as ReferenceBinding[];
    const voice = recordOf(group.voice);
    // 段级音色覆写可能只给 voiceStorageKey（无 url）；storageKey 同样是可用媒体身份，
    // 不能因为本体没有 url 就把手指派的音色挡在参考绑定之外（resolveRef 以 storageKey 优先）。
    const voiceUrl = String(voice.url || "");
    const voiceStorageKey = String(voice.storageKey || "");
    if (group.voiceEnabled === true && (voiceUrl || voiceStorageKey)) {
        refs.push({
            id: stableReferenceId("binding", `${groupId}:voice`),
            assetId: String(voice.assetId || "") || stableReferenceId("asset", `${characterNodeId}:voice`),
            label: `${characterName} · ${String(voice.name || "声线")}`,
            role: "character_voice",
            tags: ["character-group"],
            enabled: true,
            usage: "reference",
            subjectId,
            mediaType: "audio",
            url: voiceUrl || voiceStorageKey,
            storageKey: voiceStorageKey || undefined,
            sourceNodeId: characterNodeId,
            groupId,
        });
    }
    return refs;
}

/** Refresh group snapshots in their saved slots so existing Picture/Audio numbers keep their meaning. */
function resolveCharacterGroupSlots(bindings: ReferenceBinding[], segment: Record<string, unknown>) {
    const groups = recordOf(segment.h3CharacterGroups);
    const derived = Object.values(groups).flatMap((raw) => characterGroupBindings(recordOf(raw)));
    const derivedIds = new Set(derived.map((binding) => binding.id));
    const used = new Set<string>();
    const orderAliases = new Map<string, string>();
    const ordered = bindings.flatMap((binding) => {
        const mediaType = binding.mediaType || inferReferenceMediaType(binding);
        if (!binding.groupId) {
            if (derivedIds.has(binding.id)) return [];
            const twin = findCharacterGroupTwin(binding, derived);
            if (twin) {
                orderAliases.set(binding.id, twin.id);
                if (used.has(twin.id)) return [];
                used.add(twin.id);
                const authored = binding as ReferenceBinding & { order?: number };
                return [{
                    ...twin,
                    ...(authored.label ? { label: authored.label } : {}),
                    ...(authored.pictureBindingId ? { pictureBindingId: authored.pictureBindingId } : {}),
                    ...(authored.order !== undefined ? { order: authored.order } : {}),
                } as ReferenceBinding];
            }
            return [binding];
        }
        // Legacy IDs may differ from today's derived IDs; the group/outfit identifies the slot.
        const current = derived.find((item) => item.groupId === binding.groupId
            && item.outfitId === binding.outfitId
            && item.mediaType === mediaType);
        if (!current || used.has(current.id)) return [];
        used.add(current.id);
        orderAliases.set(binding.id, current.id);
        return [current];
    });
    // Saved slot IDs can differ from freshly derived IDs (e.g. disabling an
    // earlier outfit changes the derived index). Keep the saved slot position.
    const referenceOrder = Array.isArray(segment.referenceOrder)
        ? [...new Set(segment.referenceOrder.map(id => orderAliases.get(String(id)) ?? id))]
        : segment.referenceOrder;
    return { bindings: applyReferenceOrder([...ordered, ...derived.filter((binding) => !used.has(binding.id))], referenceOrder,
        (binding) => binding.id), referenceOrder };
}

export function resolveCharacterGroupBindings(bindings: ReferenceBinding[], segment: Record<string, unknown>) {
    return resolveCharacterGroupSlots(bindings, segment).bindings;
}

export function compileReferenceSubmission(project: Record<string, unknown>, segment: Record<string, unknown>, options: { collapseSceneSlots?: boolean; strictAuthoredReferences?: boolean; sceneDigest?: (storageKey: string) => string | undefined } = {}): ReferenceCompilation {
    const catalog = new Map(referenceCatalogOf(project).map((asset) => [asset.id, asset]));
    const { bindings: rawBindings, migratedLegacyRefs } = referenceBindingsOf(segment);
    const { bindings: originalBindings, referenceOrder } = resolveCharacterGroupSlots(rawBindings, segment);
    const shotIds = (Array.isArray(segment.storyboardShots) ? segment.storyboardShots : [])
        .map((shot) => String(recordOf(shot).referenceBindingId || "")).filter(Boolean);
    const bindings = orderReferencesForSubmission(originalBindings, shotIds,
        (binding) => binding.id,
        (binding) => binding.enabled && binding.role === "storyboard" && (binding.mediaType || inferReferenceMediaType(binding)) === "image",
        (binding) => binding.enabled
        && binding.role !== "storyboard"
        && (binding.mediaType || inferReferenceMediaType(binding)) === "image"
        && Boolean(binding.subjectId || binding.groupId), referenceOrder);
    const issues: ReferenceIssue[] = validateH3CharacterGroups(project, segment);
    const counters: Record<ReferenceMediaType, number> = { image: 0, video: 0, audio: 0 };
    const references = bindings.filter((binding) => binding.enabled).flatMap((binding): CompiledReference[] => {
        const asset = catalog.get(binding.assetId);
        if (binding.mediaBinding === "fixed_archive" && binding.mediaType === "image" && binding.storageKey) {
            const ordinal = ++counters.image;
            return [{ ...binding, sourceNodeId: undefined, mediaType: "image", ordinal, token: `<Picture ${ordinal}>`,
                url: `/media/${encodeURIComponent(binding.storageKey)}` }];
        }
        const sourceMedia = sourceMediaOf(project, { ...binding, sourceNodeId: binding.sourceNodeId || asset?.sourceNodeId });
        if (sourceMedia.selectionError) issues.push({ severity: "error", code: "source_result_unavailable", bindingId: binding.id, message: String(sourceMedia.selectionError) });
        const { selectionError: _selectionError, ...resolvedSourceMedia } = sourceMedia;
        // Check explicit looks before asset defaults. Only a derived character-group
        // row is authoritative for a group; saved binding fields remain display snapshots.
        const resolved = resolveBindingMedia(binding, resolvedSourceMedia, asset);
        const merged = {
            ...binding,
            ...(asset || {}),
            ...resolvedSourceMedia,
            ...(resolved.storageKey ? { storageKey: resolved.storageKey, url: `/media/${encodeURIComponent(resolved.storageKey)}` }
                : resolved.url ? { storageKey: undefined, url: resolved.url } : {}),
            id: binding.id,
            assetId: binding.assetId,
            enabled: binding.enabled,
            usage: binding.usage,
            role: binding.role,
            label: binding.label,
            tags: binding.tags,
            subjectId: binding.subjectId,
            sourceNodeId: binding.sourceNodeId || asset?.sourceNodeId,
        } as ReferenceBinding & ProjectReferenceAsset;
        const mediaType = inferReferenceMediaType(merged);
        if (!merged.storageKey && !merged.url) {
            issues.push({ severity: "error", code: "reference_media_missing", bindingId: binding.id, message: `参考“${binding.label}”没有可用媒体` });
            return [];
        }
        if (!asset && binding.assetId) issues.push({ severity: "warning", code: "catalog_asset_missing", bindingId: binding.id, message: `参考“${binding.label}”尚未登记到项目参考库，将使用绑定快照` });
        // overridden 警告只在默认绑定（权威=资产主图）且快照与生效键不一致时发：此时快照是
        // 过期副本，资产换主图使默认绑定跟随，正当语义保留。显式 look/造型组权威源命中时
        // 不警告——快照不一致是副本漂移，以权威后缀/目录为准，不构成覆盖。
        const bindingStorageKey = String(binding.storageKey || "").trim();
        const effectiveStorageKey = String(merged.storageKey || "").trim();
        if (resolved.authority === "asset-primary" && bindingStorageKey && effectiveStorageKey && bindingStorageKey !== effectiveStorageKey) {
            const overriddenBy = String(recordOf(resolvedSourceMedia).storageKey || "").trim() === effectiveStorageKey ? "源节点媒体" : "项目参考库快照";
            issues.push({ severity: "warning", code: "binding_storage_key_overridden", bindingId: binding.id, message: `参考“${binding.label}”绑定快照 storageKey=${bindingStorageKey} 提交时被${overriddenBy}覆盖为 ${effectiveStorageKey}（assetId=${binding.assetId}）；片段级选图不会生效，需更新资产主图或修正绑定派生` });
        }
        if (binding.role === "palette") issues.push({ severity: "warning", code: "palette_as_runtime_reference", bindingId: binding.id, message: `“${binding.label}”是色卡；仅在模型确实需要图像色彩锚点时保留` });
        const ordinal = ++counters[mediaType];
        const token = mediaType === "image" ? `<Picture ${ordinal}>` : mediaType === "video" ? `<Video ${ordinal}>` : `<Audio ${ordinal}>`;
        return [{ ...merged, mediaType, ordinal, token }];
    });
    // 重复图片会占用多个 Picture 槽位，但这是可提交的输入；记录提示供诊断，不能因此阻断生成。
    const mediaOwners = new Map<string, CompiledReference>();
    const subjectMedia = new Map<string, CompiledReference>();
    for (const reference of references) {
        if (reference.mediaType !== "image" || !reference.storageKey) continue;
        const subjectKey = String(reference.subjectId || reference.groupId || "");
        let duplicateForSubject = false;
        if (subjectKey) {
            const key = `${reference.storageKey}\0${subjectKey}`;
            const prior = subjectMedia.get(key);
            if (prior) {
                duplicateForSubject = true;
                issues.push({ severity: "warning", code: "duplicate_reference_media", bindingId: reference.id, message: `参考“${reference.label}”与“${prior.label}”是同一主体的同一张图；仍按两条绑定提交` });
            } else subjectMedia.set(key, reference);
        }
        const priorOwner = mediaOwners.get(reference.storageKey);
        if (priorOwner && priorOwner.id !== reference.id && !duplicateForSubject) {
            issues.push({ severity: "warning", code: "shared_reference_media", bindingId: reference.id, message: `参考“${reference.label}”与“${priorOwner.label}”使用同一媒体；确认确实需要共用` });
        } else if (!priorOwner) mediaOwners.set(reference.storageKey, reference);
    }
    const semanticPrompt = String(segment.prompt || "");
    const bySubjectId = new Map<string, { reference: CompiledReference; ordinal: number }>();
    let nextSubjectOrdinal = 1;
    const registerSubject = (reference: CompiledReference, ids: Array<string | undefined>) => {
        const aliases = [...new Set(ids.filter((id): id is string => Boolean(id)))];
        const existing = aliases.map((id) => bySubjectId.get(id)).find(Boolean);
        const subject = existing || { reference, ordinal: nextSubjectOrdinal++ };
        aliases.forEach((id) => { if (!bySubjectId.has(id)) bySubjectId.set(id, subject); });
    };
    // Assign character/subject IDs first, independently of the image order. Storyboard
    // images can appear before character refs in the input list but must not push
    // `<Subject 1>` to `<Subject 4>`; their `<Picture N>` numbers remain unchanged.
    references.filter((reference) => reference.mediaType === "image" && (reference.subjectId || reference.groupId)).forEach((reference) => {
        registerSubject(reference, [reference.subjectId, reference.groupId, reference.id]);
    });
    references.filter((reference) => reference.role === "storyboard").forEach((reference) => {
        (reference.storyboardSubjectIds || []).forEach((id) => {
            if (!bySubjectId.has(id)) registerSubject(reference, [id]);
        });
    });
    const characterNames = new Map<string, string>();
    for (const item of Object.values(recordOf(segment.h3CharacterGroups))) {
        const group = recordOf(item);
        const id = String(group.subjectId || group.characterNodeId || "").trim();
        const name = String(group.characterName || "").trim();
        if (id && name) characterNames.set(id, name);
    }
    const subjectMap = createH3SubjectMap(references, characterNames);
    const actualById = new Map(references.map(ref => [ref.id, ref]));
    const priorPictureSlots = new Map<number, CompiledReference>();
    let priorOrdinal = 0;
    for (const ref of originalBindings) {
        if (!ref.enabled || (ref.mediaType || inferReferenceMediaType(ref)) !== "image") continue;
        const actual = actualById.get(ref.id);
        priorOrdinal++;
        if (actual) priorPictureSlots.set(priorOrdinal, actual);
    }
    const authored = resolveH3AuthoredReferences(semanticPrompt, references, priorPictureSlots, subjectMap,
        options.strictAuthoredReferences === true, Boolean(recordOf(segment.productionClipProjection).targetId));
    issues.push(...authored.issues);
    // Old free-form prompts retain the historical binding move. Structured,
    // witnessed identities instead take precedence over every numeric snapshot.
    // Formal editors already number the canonical manifest (including storyboard-first placement).
    // Only legacy unbound nodes can contain free text authored against raw binding-array positions.
    const usesLegacyOrder = !recordOf(segment.productionClipProjection).targetId && !authored.recognized && !promptUsesSubmissionPictureOrder(semanticPrompt, segment, references, bySubjectId)
        && bindings.some((binding, index) => binding.id !== originalBindings[index]?.id);
    const legacyPromptPictureOrdinals = usesLegacyOrder ? Object.fromEntries([...priorPictureSlots].map(([n, ref]) => [ref.id, n])) : undefined;
    issues.push(...savedReferencePromptIssues(segment, { references, subjectMap, legacyPromptPictureOrdinals }));
    const orderedPrompt = usesLegacyOrder
        ? mapH3PromptOutsideDialogue(semanticPrompt, part => remapPictureTags(part, originalBindings.filter((binding) => binding.enabled), bindings.filter((binding) => binding.enabled),
            (binding) => binding.id, (binding) => (binding.mediaType || inferReferenceMediaType(binding)) === "image"))
        : authored.prompt;
    validatePromptReferences(noDialogue(orderedPrompt), references, undefined, issues);
    const compiledPrompt = mapH3PromptOutsideDialogue(orderedPrompt, part => part
        .replace(/<(subject|picture|video|audio)\s+(\d+)>/giu, (_marker, kind: string, ordinal: string) => `<${kind[0].toUpperCase()}${kind.slice(1).toLowerCase()} ${ordinal}>`)
        .replace(/(<Subject\s+\d+>)(?=[\p{L}\p{N}(])/gu, "$1 "));
    const promptWithBoundSubjects = authored.issues.length ? compiledPrompt : bindLiteralSubjectsToPictures(compiledPrompt, references, bySubjectId, authored.authored);
    const projection = recordOf(segment.productionClipProjection);
    if (projection.outfitPromptConflict && projection.outfitPromptConflict === bytesToHex(sha256(new TextEncoder().encode(semanticPrompt)))) {
        issues.push({ severity: "error", code: "shot_outfit_prompt_stale", message: "旧提示词引用的造型图槽已改变，无法唯一换算。请在这个 Clip 中修正旧 Picture 引用后再提交。" });
    }
    const planned = projection.shotOutfits;
    const schedule = Array.isArray(planned) ? planned.map(recordOf) : [];
    // Global outfit guidance would demand every selected costume at once in a transformation.
    const scheduled = new Set(schedule.map(item => item.subjectId));
    const wearerOrdinals = authored.issues.length ? new Map<string, number>()
        : new Map([...outfitSubjectOrdinals(compiledPrompt, references), ...authored.authored]);
    const globalGuidance = bindOutfitReferenceDetails(promptWithBoundSubjects, project, segment,
        references.filter(ref => !scheduled.has(ref.subjectId)), wearerOrdinals);
    const promptWithBoundOutfits = bindShotOutfitSchedule(globalGuidance, project, schedule, references, wearerOrdinals, issues, Boolean(projection.targetId));
    const sceneProjection = !options.collapseSceneSlots
        ? { references, prompt: promptWithBoundOutfits, aliases: {} }
        : collapseDuplicateScenePictures(segment, references, promptWithBoundOutfits, options.sceneDigest);
    if (sceneProjection.references !== references) {
        for (let i = issues.length - 1; i >= 0; i--) {
            const issue = issues[i];
            if (issue.bindingId && Object.hasOwn(sceneProjection.aliases, issue.bindingId)
                && ["duplicate_reference_media", "shared_reference_media"].includes(issue.code)) issues.splice(i, 1);
        }
    }
    validateLimits(segment, semanticPrompt, sceneProjection.references, issues);
    // 逻辑编号 ↔ 稳定身份：只读校验，只追加 warning，不改正文、不阻断生成。
    // assertReferenceCompilation 只过滤 severity==="error"，issues 由 h3_get_clip_references 原样透传。
    const finalReferences = sceneProjection.references.map(ref => ({ ...ref,
        label: ref.label.replace(/<(?:Picture|Video|Audio)\s+\d+>/giu, ref.token)
    }));
    const finalById = new Map(finalReferences.map(ref => [ref.id, ref]));
    const originalByPicture = new Map(references.filter(ref => ref.mediaType === "image").map(ref => [ref.ordinal, ref]));
    const projectedSubjects = subjectMap.map(row => ({ ...row, pictures: [...new Set(row.pictures.flatMap(slot => {
        const source = originalByPicture.get(slot);
        const output = source && finalById.get(sceneProjection.aliases[source.id] || source.id);
        return output ? [output.ordinal] : [];
    }))] }));
    const submissionLabelMap = buildLabelMap(finalReferences);
    issues.push(...validateReferenceIdentity(sceneProjection.prompt, submissionLabelMap));
    return { semanticPrompt, compiledPrompt: sceneProjection.prompt, bindings, references: finalReferences, issues, migratedLegacyRefs,
        subjectMap: projectedSubjects, ...(legacyPromptPictureOrdinals ? { legacyPromptPictureOrdinals } : {}), ...(authored.recognized && !authored.issues.length ? { authoredReferencePrompt: authored.prompt } : {}),
        labelMap: submissionLabelMap, labelMapHash: labelMapHash(submissionLabelMap),
        ...(Object.keys(sceneProjection.aliases).length ? { sceneReferenceAliases: sceneProjection.aliases,
            sceneAuthoredOrdinals: Object.fromEntries(references.filter(ref => ref.mediaType === "image").map(ref => [ref.id, ref.ordinal])) } : {}) };
}

/** Explicit frame role or first/last-frame usage; ordinary references are not removable here. */
export function isClipStoryboardFrame(ref: Record<string, unknown>) {
    return (ref.mediaType || "image") === "image"
        && (ref.role === "storyboard" || ref.role === "keyframe"
            || ref.usage === "first_frame" || ref.usage === "last_frame");
}

/** An older Clip may store its first/last frame under an ordinary role. Route
 * only removal of such rows through the detach command; role/usage edits stay ordinary. */
export function removesLegacyClipAnchor(before: Record<string, unknown>, after: Record<string, unknown>) {
    const refs = (segment: Record<string, unknown>) =>
        (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).map(recordOf);
    const remaining = new Set(refs(after).map(ref => ref.id));
    return refs(before).some(ref => ref.id && !remaining.has(ref.id)
        && ref.role !== "storyboard" && ref.role !== "keyframe" && isClipStoryboardFrame(ref));
}

/** Only authored Shot slot values: archive URLs, UI labels and unrelated references are not edit identities. */
export function clipStoryboardEditState(segment: Record<string, unknown>, includeLegacyAnchors = false) {
    const rows = Array.isArray(segment.storyboardShots) ? segment.storyboardShots.map(recordOf) : [];
    const refs = (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).map(recordOf)
        .filter(ref => isClipStoryboardFrame(ref) && (includeLegacyAnchors || ref.role === "storyboard" || ref.role === "keyframe"));
    const byId = new Map(refs.map(ref => [String(ref.id || ""), ref]));
    const boundIds = new Set(rows.map(slot => String(slot.referenceBindingId || "")));
    const media = (ref: Record<string, unknown> = {}) => [
        String(ref.id || ""), String(ref.storageKey || ref.url || ""), String(ref.sourceNodeId || ""),
        String(ref.assetId || ""), ref.enabled !== false, String(ref.role || ""), includeLegacyAnchors ? String(ref.usage || "") : "",
    ];
    return {
        layout: canonicalProduction(rows.map(slot => [String(slot.id || ""), Number(slot.duration)])),
        slots: new Map(rows.map(slot => {
            const id = String(slot.referenceBindingId || "");
            return [String(slot.id || ""), canonicalProduction([id, media(byId.get(id))])] as const;
        })),
        unbound: canonicalProduction(refs.filter(ref => !boundIds.has(String(ref.id || ""))).map(media)
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])))),
    };
}

/** Capture the source selectors paired with the *displayed* H3 references, never a later GET. */
export function observedSegmentLook(projectionValue: unknown, subjectId: string): import("../drama/production-contract.js").SegmentLookBaseline | undefined {
    const projection = recordOf(projectionValue);
    const shots = recordOf(recordOf(projection.lookBaselines)[subjectId]);
    if (Object.keys(shots).length && Object.values(shots).every(value => typeof value === "string")) {
        return { shots: { ...shots } as Record<string, string> };
    }
    if (typeof projection.sourceHash === "string" && projection.sourceHash) return { sourceHash: projection.sourceHash };
}

/** Production policy scopes archived media by its authored use, not only its bytes or regenerated binding ID. */
export function referencePolicyMediaKey(binding: Record<string, unknown>) {
    const key = String(binding.storageKey || "").trim();
    if (!key) return "";
    const usage = ["first_frame", "last_frame"].includes(String(binding.usage)) ? binding.usage : "reference";
    return JSON.stringify([key, inferReferenceRole(binding), usage, binding.mediaBinding || "", binding.subjectId || "", binding.pictureBindingId || "",
        binding.retentionLevel || "", Array.isArray(binding.picturePurpose) ? [...new Set(binding.picturePurpose)].sort() : []]);
}

// Select only authored fields. The display can regenerate url, ordinal, order,
// defaults and transport metadata even when the user touched a different slot.
export const referenceEditContentKey = (r: Record<string, unknown>) => canonicalProduction([
    r.id, r.assetId, r.storageKey || r.url || "", r.role || "other", r.usage || "reference", inferReferenceMediaType(r),
    r.sourceNodeId, r.resultSelectionPolicy, r.mediaBinding, r.subjectId, r.pictureBindingId, r.picturePurpose,
    r.retentionLevel, r.label, r.description, r.tags || [], r.storyboardSubjectIds, r.groupId, r.outfitId,
]);

/** Baseline of the ordinary slots an H3 full-list edit can overwrite. */
export function clipReferenceEditFingerprint(segment: Record<string, unknown>) {
    const ordinary = referenceBindingsOf(segment).bindings.filter(ref => !["storyboard", "keyframe"].includes(ref.role));
    const groups = Object.values(recordOf(segment.h3CharacterGroups)).flatMap(group => characterGroupBindings(recordOf(group)));
    const known = new Set([...ordinary, ...groups].map(ref => ref.id));
    const order = (Array.isArray(segment.referenceOrder) ? segment.referenceOrder : []).filter(id => known.has(id));
    const normalized = applyReferenceOrder(ordinary, order, ref => ref.id).map(ref => {
        // A stored character-group row is a cache of a live group. Protect its slot
        // identity/position, not obsolete media/labels that this edit never writes.
        if (ref.groupId) return [ref.id, ref.groupId, ref.outfitId || "", ref.mediaType || inferReferenceMediaType(ref)];
        // UI numbering and the transport URL of an archived image are derived.
        const { order: _order, ordinal: _ordinal, url, ...binding } = ref as ReferenceBinding & { order?: unknown; ordinal?: unknown };
        return { ...binding, ...(!binding.storageKey && url ? { url } : {}) };
    });
    return canonicalProduction([[...new Set([...order, ...known])], normalized]);
}

/** A standalone reference policy write can replace the displayed ordinary slots and the
 * authored overrides. Capture both: a canvas revision can advance for unrelated work,
 * while a source exclusion can change without visibly changing today's thumbnail list. */
export function clipReferencePolicyBaseline(clip: Record<string, unknown>, sourceSegment: Record<string, unknown>) {
    return bytesToHex(sha256(new TextEncoder().encode(canonicalProduction([
        sourceSegment.id, sourceSegment.shot_ids, sourceSegment.referenceOverrides ?? {},
        clipReferenceEditFingerprint(clip),
    ]))));
}

/** Scope a server-only digest/sheet plan to the authored Clip inputs which can alter it.
 * Unrelated canvas edits (a node move, resolution, another Clip) do not invalidate the plan. */
export function referenceGroupingInputHash(segment: Record<string, unknown>, refs: readonly CompiledReference[]) {
    if (String(segment.taskMode || segment.mode || "ref2va").toLowerCase() !== "ref2va") return;
    const sheet = segment.storyboardCompositeEnabled === true;
    if (!sheet && refs.filter(isOrdinaryScenePicture).length < 2) return;
    const images = refs.filter(ref => ref.mediaType === "image").map(ref => [
        ref.id, ref.assetId, ref.storageKey || ref.url, ref.role, ref.usage, ref.groupId, ref.outfitId,
        ref.subjectId, ref.retentionLevel, [...new Set(ref.picturePurpose)].sort(),
    ]);
    // Sheet selection reads [Shot]/Picture markers in raw binding order, before H3's reordering.
    const sheetInputs = sheet && [String(segment.prompt || ""), referenceBindingsOf(segment).bindings
        .filter(ref => ref.enabled && (ref.mediaType || inferReferenceMediaType(ref)) === "image" && (ref.storageKey || ref.url))
        .map(ref => [ref.id, ref.role])];
    return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([images, sheetInputs]))));
}

/** Only ordinary archived scene images are interchangeable. Never merge first/last frames, look slots or by title. */
function collapseDuplicateScenePictures(segment: Record<string, unknown>, references: CompiledReference[], prompt: string,
    sceneDigest?: (storageKey: string) => string | undefined) {
    const aliases: Record<string, string> = Object.create(null);
    const mode = String(segment.taskMode || segment.mode || "ref2va").toLowerCase();
    if (mode !== "ref2va") return { references, prompt, aliases };
    const seen = new Map<string, CompiledReference>();
    const mapping = new Map<number, number>();
    const kept: CompiledReference[] = [];
    let picture = 0;
    const candidateCount = references.filter(isOrdinaryScenePicture).length;
    if (candidateCount < 2) return { references, prompt, aliases };
    const digestByKey = new Map<string, string | undefined>();
    for (const ref of references) {
        if (ref.mediaType !== "image") { kept.push(ref); continue; }
        const storageKey = isOrdinaryScenePicture(ref) ? ref.storageKey! : "";
        if (storageKey && !digestByKey.has(storageKey)) digestByKey.set(storageKey, sceneDigest?.(storageKey));
        const digest = storageKey ? digestByKey.get(storageKey) : undefined;
        const key = storageKey
            ? JSON.stringify([digest && /^[0-9a-f]{64}$/i.test(digest) ? `sha256:${digest.toLowerCase()}` : `key:${storageKey}`, ref.subjectId || "", ref.retentionLevel || "",
                [...new Set(ref.picturePurpose || [])].sort()])
            : "";
        const prior = key ? seen.get(key) : undefined;
        if (prior) { aliases[ref.id] = prior.id; mapping.set(ref.ordinal, prior.ordinal); continue; }
        const ordinal = ++picture;
        const next = ordinal === ref.ordinal ? ref : { ...ref, ordinal, token: `<Picture ${ordinal}>` };
        if (key) seen.set(key, next);
        mapping.set(ref.ordinal, ordinal);
        kept.push(next);
    }
    if (!Object.keys(aliases).length) return { references, prompt, aliases };
    return { references: kept, aliases, prompt: mapH3PromptOutsideDialogue(prompt, part => part.replace(/<Picture\s+(\d+)>/giu,
        (tag, ordinal: string) => mapping.has(Number(ordinal)) ? `<Picture ${mapping.get(Number(ordinal))}>` : tag)) };
}

function isOrdinaryScenePicture(ref: CompiledReference) {
    return ref.mediaType === "image" && ref.role === "scene" && ref.usage === "reference"
        && !!ref.storageKey && !ref.groupId && !ref.outfitId;
}

function promptUsesSubmissionPictureOrder(
    prompt: string,
    segment: Record<string, unknown>,
    references: CompiledReference[],
    bySubjectId: Map<string, { reference: CompiledReference; ordinal: number }>,
) {
    const images = references.filter((reference) => reference.mediaType === "image");
    const mapped = new Set<string>();
    const storyboardShots = Array.isArray(segment.storyboardShots) ? segment.storyboardShots.map(recordOf) : [];
    const storyboardBindings = images.filter((reference) => reference.role === "storyboard");
    if (storyboardBindings.length) {
        if (!storyboardShots.length) return false;
        for (const [index, shot] of storyboardShots.entries()) {
            const bindingId = String(shot.referenceBindingId || "");
            if (!bindingId) continue;
            const reference = storyboardBindings.find((item) => item.id === bindingId);
            if (!reference) return false;
            const shotNumber = index + 1;
            const anchor = new RegExp(`<Picture\\s+(\\d+)>[^\\n]*\\[Shot\\s+${shotNumber}\\]`, "i").exec(prompt);
            if (!anchor || Number(anchor[1]) !== reference.ordinal) return false;
            mapped.add(reference.id);
        }
        if (storyboardBindings.some((reference) => !mapped.has(reference.id))) return false;
    }

    const sourceByOrdinal = new Map<number, { reference: CompiledReference; ordinal: number }>();
    for (const source of bySubjectId.values()) sourceByOrdinal.set(source.ordinal, source);
    const subjectSection = /(^subject_definitions\s*[:：]\s*\r?\n)([\s\S]*?)(?=^\s*(?:summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music|storyboard_timeline)\s*[:：]|$(?![\s\S]))/im.exec(prompt);
    const subjectLines = subjectSection ? [...subjectSection[2].matchAll(/<Subject\s+(\d+)>[^\r\n]*/g)] : [];
    if (!subjectLines.length) return false;
    const subjectReferenceIds = new Set([...bySubjectId.values()].map((source) => source.reference.id));
    const explicitlyUsedPictures = new Set<number>();
    for (const match of subjectLines) {
        const source = sourceByOrdinal.get(Number(match[1]));
        const pictureNumbers = [...new Set([...match[0].matchAll(/<Picture\s+(\d+)>/gi)].map((picture) => Number(picture[1])))];
        if (!pictureNumbers.length) return false;
        for (const pictureNumber of pictureNumbers) {
            if (!Number.isSafeInteger(pictureNumber) || explicitlyUsedPictures.has(pictureNumber)) return false;
            explicitlyUsedPictures.add(pictureNumber);
            if (source) {
                // A bound Subject explicitly names the same Picture slot that its
                // stable subject binding occupies in the final submission order.
                // In that case an older persisted referenceOrder must not rebase it.
                const reference = source.reference;
                const candidate = images[pictureNumber - 1];
                if (!candidate || !(candidate.id === reference.id
                    || (reference.subjectId && candidate.subjectId === reference.subjectId)
                    || (reference.groupId && candidate.groupId === reference.groupId))) return false;
                for (const candidate of images) {
                    if (candidate.id === reference.id || (reference.subjectId && candidate.subjectId === reference.subjectId)
                        || (reference.groupId && candidate.groupId === reference.groupId)) mapped.add(candidate.id);
                }
            } else {
                // Non-entity references such as an environment image can be
                // explicitly assigned to their final Picture slot as well.
                const reference = images[pictureNumber - 1];
                if (!reference || subjectReferenceIds.has(reference.id) || reference.role === "storyboard") return false;
                mapped.add(reference.id);
            }
        }
    }

    return images.length > 0 && images.every((reference) => mapped.has(reference.id));
}

/**
 * 单一选图解析器：返回权威 storageKey 与权威源类型。
 * - `look`：pictureBindingId 尾部 :look: 解码 storageKey（唯一权威，忽略快照/url）。
 *   角色组造型绑定（groupId+outfitId）同理：权威为造型目录该 outfit 的 storageKey。
 * - `asset-primary`：默认绑定无 look/造型组权威时，跟随资产主图（catalog 或源节点媒体）。
 *   注意现行资产解析（catalog.assetId → asset.storageKey、sourceMediaOf 源节点）即主图权威的
 *   既有实现；此处仅消费已解析的 asset/sourceMedia，不另行按 characterPrimaryIndex 重算，
 *   避免与现行 catalog 权威双轨。资产换主图即更新 catalog/源节点，默认绑定随之跟随。
 * - `snapshot-fallback`：两权威源都取不到时才用 binding.storageKey 快照兜底。
 */
function resolveBindingMedia(
    binding: ReferenceBinding,
    resolvedSourceMedia: Record<string, unknown>,
    asset: ProjectReferenceAsset | undefined,
): { storageKey: string; url?: string; authority: "look" | "asset-primary" | "snapshot-fallback" | "none" } {
    // This row is derived from the Clip group, never from its older binding snapshot.
    // The checker separately verifies its exact key against the source character catalog.
    if (binding.groupId && binding.outfitId) {
        const storageKey = String(binding.storageKey || "").trim();
        const url = String(binding.url || "").trim();
        return { storageKey, ...(url ? { url } : {}), authority: "look" };
    }
    // 独立的正式造型绑定只认 :look: 后缀，不用主图或展示快照改写其选图。
    const pictureBindingId = String(binding.pictureBindingId || "").trim();
    if (pictureBindingId.startsWith("picture:")) {
        const lookIndex = pictureBindingId.lastIndexOf(":look:");
        if (lookIndex >= 0) {
            let lookStorageKey = "";
            try { lookStorageKey = decodeURIComponent(pictureBindingId.slice(lookIndex + ":look:".length)).trim(); } catch { lookStorageKey = ""; }
            if (lookStorageKey) return { storageKey: lookStorageKey, authority: "look" };
        }
    }
    // A pinned formal picture already resolved by the production binding
    // must not be replaced by the node/catalog cover.
    if (binding.pictureBindingId && binding.resultSelectionPolicy?.mode === "selected_result") {
        const pinned = String(resolvedSourceMedia.storageKey || binding.storageKey || "").trim();
        if (pinned) return { storageKey: pinned, authority: "look" };
    }
    // 2) 默认绑定：资产主图权威（源节点媒体优先于 catalog，与既有合并次序一致）。
    const assetKey = String(recordOf(resolvedSourceMedia).storageKey || asset?.storageKey || "").trim();
    if (assetKey) return { storageKey: assetKey, authority: "asset-primary" };
    // 3) 兜底快照；仍无则 none（由调用方按 reference_media_missing 告警/报错，不静默选图）。
    const snapshot = String(binding.storageKey || "").trim();
    if (snapshot) return { storageKey: snapshot, authority: "snapshot-fallback" };
    return { storageKey: "", authority: "none" };
}

function sourceMediaOf(project: Record<string, unknown>, binding: ReferenceBinding) {
    if (!binding.sourceNodeId) return {};
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
    const node = nodes.find((item) => String(item.id || "") === binding.sourceNodeId);
    if (!node) return {};
    const metadata = recordOf(node.metadata);
    let media = metadata;
    if (node.type === "scene") media = recordOf(metadata.sceneImage);
    else if (node.type === "config" && metadata.smart === true && (metadata.generationMode || "image") === "image") {
        const selected = selectSmartImageResult(metadata, binding.resultSelectionPolicy);
        if (selected.error) return { selectionError: selected.error };
        media = selected.image || metadata;
    } else if (node.type === "character") return {};
    const storageKey = String(media.storageKey || recordOf(media.assetRef).storageKey || "");
    const url = String(media.content || media.url || media.localUrl || media.sourceUrl || "");
    if (!storageKey && !url) return {};
    return { ...(storageKey ? { storageKey } : {}), ...(url ? { url } : {}), ...(media.mimeType ? { mimeType: String(media.mimeType) } : {}) };
}

/** Resolve formal Shot choices against the actual enabled submission slots. Persisted
 * prose is never rewritten by this step, and reordering Pictures cannot change the chosen outfit. */
function bindShotOutfitSchedule(prompt: string, project: Record<string, unknown>, schedule: Record<string, unknown>[],
    references: CompiledReference[], wearerOrdinals: ReadonlyMap<string, number>, issues: ReferenceIssue[], formal: boolean) {
    const authored = formal ? authoredShotOutfitDirectives(prompt, references, wearerOrdinals, schedule, issues) : undefined;
    if (authored?.conflict) return prompt;
    const lines = new Set<string>();
    for (const choice of schedule) {
        const matches = references.filter(ref => isOutfitCharacterReference(ref) && ref.subjectId === choice.subjectId
            && ref.storageKey && ref.storageKey === choice.storageKey && ref.pictureBindingId && ref.pictureBindingId === choice.pictureBindingId);
        if (matches.length !== 1) {
            issues.push({ severity: "error", code: "shot_outfit_reference_mismatch",
                message: `镜头 ${choice.shot} 的造型 ${choice.pictureBindingId} 未对应唯一启用的角色参考图；请检查本段参考策略。` });
            continue;
        }
        const ref = matches[0];
        const ordinal = wearerOrdinals.get(String(choice.subjectId));
        if (!ordinal) {
            issues.push({ severity: "warning", code: "shot_outfit_subject_ambiguous", bindingId: ref.id,
                message: `镜头 ${choice.shot} 的造型图 ${ref.token} 无法唯一对应正文中的角色 Subject，已省略自动服装指令。` });
            continue;
        }
        if (authored?.has(choice.shot, ordinal, ref.ordinal)) continue;
        const node = Array.isArray(project.nodes) ? project.nodes.map(recordOf).find(n => n.id === ref.sourceNodeId) : undefined;
        const images = recordOf(node?.metadata).characterImages;
        const image = Array.isArray(images) ? images.map(recordOf).find(img => img.storageKey === ref.storageKey) : undefined;
        const description = String(image?.outfitDescription || image?.outfit || "").trim();
        lines.add(`Shot ${choice.shot}: <Subject ${ordinal}> wears the outfit from ${ref.token}${description ? ` (${description})` : ""}.`);
    }
    if (!lines.size || !prompt.trim()) return prompt;
    const guidance = [...lines].join("\n");
    const section = /^(detailed_description\s*[:：][^\S\r\n]*)(?:\r?\n|$)/im;
    return section.test(prompt) ? prompt.replace(section, (_, heading: string) => heading + "\n" + guidance + "\n")
        : prompt.trimEnd() + "\n" + guidance;
}

function bindOutfitReferenceDetails(
    prompt: string,
    project: Record<string, unknown>,
    segment: Record<string, unknown>,
    references: CompiledReference[],
    wearerOrdinals: ReadonlyMap<string, number>,
) {
    const groups = Object.values(recordOf(segment.h3CharacterGroups)).map(recordOf);
    const nodes = Array.isArray(project.nodes) ? project.nodes.map(recordOf) : [];
    const additions = new Map<number, Array<{ token: string; instruction: string }>>();
    for (const reference of references) {
        if (!isOutfitCharacterReference(reference) || !reference.outfitId || !reference.groupId || !reference.sourceNodeId) continue;
        const sourceGroups = groups.filter(group => group.id === reference.groupId &&
            group.characterNodeId === reference.sourceNodeId);
        if (sourceGroups.length !== 1) continue;
        const [group] = sourceGroups;
        const ordinal = wearerOrdinals.get(reference.subjectId);
        if (!ordinal) continue;
        const outfits = Array.isArray(group.outfits) ? group.outfits.map(recordOf) : [];
        const outfit = outfits.find(item => item.id === reference.outfitId && h3OutfitMediaKey(item) === h3OutfitMediaKey(reference));
        if (!outfit || outfit.enabled === false) continue;
        const characterNodeId = String(group.characterNodeId || reference.sourceNodeId || "");
        const characterNode = nodes.find((item) => String(item.id || "") === characterNodeId);
        const metadata = recordOf(characterNode?.metadata);
        const images = Array.isArray(metadata.characterImages) ? metadata.characterImages.map(recordOf) : [];
        const key = h3OutfitMediaKey(reference);
        const outfitImage = key ? images.find((item) => h3OutfitMediaKey(item) === key) : undefined;
        const description = String(outfitImage?.outfitDescription || outfit.outfitDescription || outfit.description || "").trim();
        const purposes = [...(Array.isArray(reference.picturePurpose) ? reference.picturePurpose : []), ...(Array.isArray(outfit.picturePurpose) ? outfit.picturePurpose : [])].map(String);
        // A character image can be present in the outfit group while serving only as
        // the identity reference. Add wardrobe instructions only when that role is
        // explicit or the user supplied an outfit description for this image.
        const clothing = purposes.includes("wardrobe") || purposes.includes("clothing");
        if (purposes.length && !clothing) continue;
        if (!clothing && !description) continue;
        const instruction = description
            ? `Authored outfit description: ${description}. Match these details and the exact visible design; do not substitute or redesign it.`
            : "This is the exact outfit reference for this Subject. Reproduce its visible clothing design without substitution, simplification, or invented details.";
        const items = additions.get(ordinal) || [];
        items.push({ token: reference.token, instruction });
        additions.set(ordinal, items);
    }
    if (!additions.size) return prompt;
    const section = subjectDefinitionsPattern.exec(prompt);
    if (!section) return prompt;
    const linkedSection = section[2].replace(/^[ \t]*<Subject\s+(\d+)>[^\r\n]*/gm, (line, ordinalText: string) => {
        const items = additions.get(Number(ordinalText));
        if (!items?.length) return line;
        const missing = items.filter(({ token }) => !line.includes(token));
        if (missing.length) return line;
        const detail = [...new Set(items.map(({ instruction }) => instruction))].filter(instruction => !line.includes(instruction)).join(" ");
        return detail ? `${line.trimEnd().replace(/[.。]+$/u, "")}; ${detail}` : line;
    });
    return `${prompt.slice(0, section.index)}${section[1]}${linkedSection}${prompt.slice(section.index + section[0].length)}`;
}

/** Resolve one image for a formal binding. Existing clips retain their legacy primary-image rule. */
export function selectSmartImageResult(metadataValue: unknown, policy?: NodeImageSelectionPolicy) {
    const metadata = recordOf(metadataValue);
    let implicitPrimarySelection = false;
    if (policy?.mode === "node_selection") {
        const nodePolicy = recordOf(metadata.smartImageReferenceSelection);
        if (nodePolicy.mode === "selected_result" && typeof nodePolicy.resultId === "string" && nodePolicy.resultId) policy = { mode: "selected_result", resultId: nodePolicy.resultId };
        else if (nodePolicy.mode === undefined) {
            const primaryImageId = String(metadata.primaryImageId || "");
            if (primaryImageId) {
                policy = { mode: "selected_result", resultId: primaryImageId };
                implicitPrimarySelection = true;
            }
            else {
                policy = { mode: "selected_result", resultId: "" };
                implicitPrimarySelection = true;
            }
        } else if (nodePolicy.mode === "latest_success") policy = { mode: "latest_success" };
        else return { error: "智能节点的引用选择策略无效；不会回退到浏览中的图片。" };
    }
    const images = Array.isArray(metadata.images) ? metadata.images.map(recordOf) : [];
    // 只把真正可引用的结果算作 candidate：失败/运行中的槽位即使带 storageKey 也不能被引用。
    // 没有写 status 的条目是历史画布上的已完成结果，按契约继续可用。
    const completed = (item: Record<string, unknown>) => Boolean(item.storageKey) && (item.status === undefined || item.status === "success");
    if (policy?.mode === "latest_success") {
        const image = images.map((item, index) => ({ item, index })).filter(entry => completed(entry.item)).sort((left, right) => {
            const leftSequence = Number.isSafeInteger(Number(left.item.generationTaskSequence)) ? Number(left.item.generationTaskSequence) : undefined;
            const rightSequence = Number.isSafeInteger(Number(right.item.generationTaskSequence)) ? Number(right.item.generationTaskSequence) : undefined;
            if (leftSequence !== undefined && rightSequence !== undefined && leftSequence !== rightSequence) return leftSequence - rightSequence;
            if (leftSequence !== undefined && rightSequence === undefined) return 1;
            if (leftSequence === undefined && rightSequence !== undefined) return -1;
            const leftTime = String(left.item.generationTaskCreatedAt || ""), rightTime = String(right.item.generationTaskCreatedAt || "");
            if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
            const leftOutput = Number.isSafeInteger(Number(left.item.generationOutputIndex)) ? Number(left.item.generationOutputIndex) : left.index;
            const rightOutput = Number.isSafeInteger(Number(right.item.generationOutputIndex)) ? Number(right.item.generationOutputIndex) : right.index;
            return leftOutput - rightOutput || left.index - right.index;
        }).at(-1)?.item;
        return image ? { image } : { error: "智能节点没有成功归档的图片结果；不会引用运行中、失败或占位图片。" };
    }
    if (policy?.mode === "selected_result") {
        const image = images.find(item => item.id === policy.resultId && completed(item));
        if (!image && implicitPrimarySelection) {
            const firstAvailable = images.find(completed);
            return firstAvailable ? { image: firstAvailable } : { error: "智能节点没有成功归档的图片结果；不会引用运行中、失败或占位图片。" };
        }
        return image ? { image } : { error: `选定历史结果 ${policy.resultId} 不存在、未成功或未归档。` };
    }
    const legacy = images.find(item => item.id === metadata.primaryImageId && (item.content || item.storageKey))
        || images.find(item => item.content || item.storageKey);
    return legacy ? { image: legacy } : { image: metadata };
}

function bindLiteralSubjectsToPictures(
    prompt: string, references: CompiledReference[],
    bySubjectId: Map<string, { reference: CompiledReference; ordinal: number }>,
    authored: ReadonlyMap<string, number>,
) {
    const section = subjectDefinitionsPattern.exec(prompt);
    if (!section) return prompt;
    const labels = [...new Set([...section[2].matchAll(/^[ \t]*<Subject\s+(\d+)>/gmu)].map(match => Number(match[1])))];
    const subjectMap = new Map<number, { pictures: string[] }>();
    const eligible = references.filter(ref => ref.mediaType === "image" && ref.usage === "reference"
        && ref.role !== "storyboard" && ref.role !== "keyframe");
    for (const ref of eligible) {
        const id = ref.subjectId || ref.groupId || ref.sourceNodeId || ref.assetId || ref.id;
        const ordinal = authored.get(id);
        if (!ordinal) continue;
        const row = subjectMap.get(ordinal) || { pictures: [] };
        row.pictures.push(ref.token);
        subjectMap.set(ordinal, row);
    }
    // The old single-declaration format is only unambiguous when there is
    // precisely one eligible subject, never in a mixed scene/character clip.
    if (!authored.size && labels.length === 1 && eligible.length === 1
        && (eligible[0].subjectId || eligible[0].groupId) && bySubjectId.size) {
        subjectMap.set(labels[0], { pictures: [eligible[0].token] });
    }
    if (!subjectMap.size) return prompt;

    const linkedSection = section[2].replace(/^[ \t]*<Subject\s+(\d+)>[^\r\n]*/gm, (line, labelText: string) => {
        // An authored Picture citation owns this definition, including non-character
        // Subjects such as environments. Only fill a definition with no image anchor;
        // a partial character registry must not add a conflicting positional guess.
        if (/<Picture\s+\d+>/u.test(line)) return line;
        const source = subjectMap.get(Number(labelText));
        if (!source) return line;
        const existingPictures = new Set([...line.matchAll(/<Picture\s+(\d+)>/g)].map((match) => `<Picture ${match[1]}>`));
        const missingPictures = source.pictures.filter((picture) => !existingPictures.has(picture));
        if (!missingPictures.length) return line;
        const pictureList = missingPictures.length === 1
            ? missingPictures[0]
            : `${missingPictures.slice(0, -1).join(", ")} and ${missingPictures.at(-1)}`;
        return `${line.trimEnd().replace(/[.。]+$/u, "")} (${pictureList}).`;
    });
    // Subject labels are semantic identities, independent of Picture slot numbers.
    return `${prompt.slice(0, section.index)}${section[1]}${linkedSection}${prompt.slice(section.index + section[0].length)}`;
}

export class ReferenceCompilationError extends Error {
    readonly code = "REFERENCE_INVALID";
    readonly issues: ReferenceIssue[];
    constructor(issues: ReferenceIssue[]) {
        super(issues.map((issue) => issue.message).join("；"));
        this.name = "ReferenceCompilationError";
        this.issues = structuredClone(issues);
    }
}

export function assertReferenceCompilation(compilation: ReferenceCompilation) {
    const errors = compilation.issues.filter((issue) => issue.severity === "error");
    if (errors.length) throw new ReferenceCompilationError(errors);
}

function validatePromptReferences(prompt: string, references: CompiledReference[], subjectCount: number | undefined, issues: ReferenceIssue[]) {
    const counts = {
        subject: subjectCount,
        picture: references.filter((reference) => reference.mediaType === "image").length,
        video: references.filter((reference) => reference.mediaType === "video").length,
        audio: references.filter((reference) => reference.mediaType === "audio").length,
    };
    const reported = new Set<string>();
    for (const match of prompt.matchAll(/<(Subject|Picture|Video|Audio)\s+(\d+)>/giu)) {
        const kind = match[1].toLowerCase() as keyof typeof counts;
        const ordinal = Number(match[2]);
        if (kind === "subject") continue;
        if (ordinal > 0 && ordinal <= counts[kind]) continue;
        const key = `${kind}:${ordinal}`;
        if (reported.has(key)) continue;
        reported.add(key);
        issues.push({ severity: "error", code: "prompt_reference_missing", message: `提示词引用了不存在或未启用的 ${match[1]} ${ordinal}` });
    }
}

function validateLimits(segment: Record<string, unknown>, semanticPrompt: string, references: CompiledReference[], issues: ReferenceIssue[]) {
    const mode = String(segment.taskMode || segment.mode || "ref2va").toLowerCase();
    const images = references.filter((reference) => reference.mediaType === "image");
    const videos = references.filter((reference) => reference.mediaType === "video");
    const audios = references.filter((reference) => reference.mediaType === "audio");
    if (mode === "t2v" && references.length) issues.push({ severity: "warning", code: "t2v_ignores_references", message: "T2V 模式不会提交参考素材" });
    if (mode === "t2v" && /<(?:Subject|Picture|Video|Audio)\s+\d+>/i.test(semanticPrompt)) {
        issues.push({ severity: "error", code: "t2v_prompt_uses_reference", message: "T2V 提示词不能引用 Picture、Video、Audio 或 Subject；请改用 I2V、FL2V 或 Ref2VA" });
    }
    if (mode === "i2v" && images.length !== 1) issues.push({ severity: "error", code: "i2v_image_count", message: "I2V 必须且只能使用 1 张图片" });
    if (mode === "fl2v" && images.length !== 2) issues.push({ severity: "error", code: "fl2v_image_count", message: "FL2V 必须使用 2 张图片作为首尾帧" });
    if (images.length > 9) issues.push({ severity: "error", code: "image_limit", message: "MiniMax H3 最多支持 9 张参考图片" });
    if (videos.length > 3) issues.push({ severity: "error", code: "video_limit", message: "MiniMax H3 最多支持 3 段参考视频" });
    if (audios.length > 3) issues.push({ severity: "error", code: "audio_limit", message: "MiniMax H3 最多支持 3 段参考音频" });
}

function normalizeAsset(value: unknown): ProjectReferenceAsset | null {
    const item = recordOf(value);
    const id = String(item.id || "");
    if (!id) return null;
    return { ...item, id, label: String(item.label || item.name || id), mediaType: inferReferenceMediaType(item), role: inferReferenceRole(item), tags: Array.isArray(item.tags) ? item.tags.map(String) : [] } as ProjectReferenceAsset;
}

function normalizeBinding(value: unknown): ReferenceBinding | null {
    const item = recordOf(value);
    const id = String(item.id || item.bindingId || "");
    const assetId = String(item.assetId || "");
    if (!id || !assetId) return null;
    const rawSelection = recordOf(item.resultSelectionPolicy);
    const resultSelectionPolicy: NodeImageSelectionPolicy | undefined = rawSelection.mode === "node_selection" ? { mode: "node_selection" } : rawSelection.mode === "latest_success" ? { mode: "latest_success" }
        : rawSelection.mode === "selected_result" && typeof rawSelection.resultId === "string" && rawSelection.resultId ? { mode: "selected_result", resultId: rawSelection.resultId } : undefined;
    return {
        ...item, id, assetId, label: String(item.label || item.name || assetId), role: inferReferenceRole(item),
        tags: Array.isArray(item.tags) ? item.tags.map(String) : [], enabled: item.enabled !== false,
        usage: ["first_frame", "last_frame"].includes(String(item.usage)) ? item.usage as ReferenceUsage : "reference",
        ...(["fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference"].includes(String(item.retentionLevel)) ? { retentionLevel: item.retentionLevel as ReferenceRetention } : {}),
        ...(item.mediaType || item.type || item.kind || item.storageKey || item.mimeType || item.url ? { mediaType: inferReferenceMediaType(item) } : {}),
        ...(resultSelectionPolicy ? { resultSelectionPolicy } : {}),
    } as ReferenceBinding;
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

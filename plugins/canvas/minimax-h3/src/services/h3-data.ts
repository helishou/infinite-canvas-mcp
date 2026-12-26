import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import type { H3CharacterGroup, H3CharacterGroupEditPatch, H3CharacterOutfit, H3CharacterVoice, H3Ref, H3ReferenceBinding, H3ReferenceRole, H3Segment } from "../types";
import { sameRef } from "./h3-compatibility";
import { H3_RUNTIME_REF_LIMITS } from "./h3-refs";
import { characterGroupBindings, compileReferenceSubmission, resolveCharacterGroupBindings, syncH3CharacterGroupSource } from "../../../../../canvas-agent/src/canvas/reference-contract";
import { applyReferenceOrder, orderReferencesForSubmission } from "../../../../../canvas-agent/src/canvas/storyboard-reference-order";

/** Bound Clips always use the authored ordinal. Missing mappings must not become node indices. */
export function h3ClipNumber(ctx: Pick<CanvasNodeContext, "production">, segment: H3Segment | undefined, index: number): number | string {
    const targetId = String(segment?.productionClipProjection?.targetId || "");
    return targetId ? ctx.production?.clipNumbers?.[targetId] ?? "?" : index + 1;
}

export function h3OutputName(node: { id?: string }, clipNumber: number | string, version?: number) {
    const source = String(node.id || "").trim().slice(-6);
    return `H3 Clip ${clipNumber}${source ? ` · ${source}` : ""}${version ? ` · v${version}` : ""}`;
}

function sameReferenceEntry(left: H3Ref, right: H3Ref) {
    if (left.bindingId && right.bindingId) return left.bindingId === right.bindingId;
    return sameRef(left, right);
}

/** Recalculate a stored H3 ordinal label after reference bindings move within a Clip. */
export function displayReferenceName(ref: H3Ref, ordinal: number, fallback: string) {
    const name = String(ref.name || "").trim();
    const kind = ref.type === "image" ? "Picture" : ref.type === "video" ? "Video" : "Audio";
    return /^<(?:Picture|Video|Audio)\s+\d+>$/u.test(name) ? "<" + kind + " " + ordinal + ">" : name || fallback;
}

function storedRefsForSegment(segment: H3Segment): H3Ref[] {
    // A production projection is authoritative even when it intentionally has
    // no references. Falling through to legacy refs/refItems here can resurrect
    // stale per-Clip images and exceed H3's reference limit in the UI.
    if (segment.productionClipProjection || segment.referenceBindings?.length) {
        const bindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings : [];
        return bindings.filter((binding) => (binding.url || binding.storageKey)).map((binding) => ({
            url: binding.url || "", type: inferH3ReferenceMediaType(binding), name: binding.label,
            storageKey: binding.storageKey, mimeType: binding.mimeType, nodeId: binding.sourceNodeId, role: binding.role,
            subjectId: binding.subjectId, storyboardSubjectIds: binding.storyboardSubjectIds, bindingId: binding.id, assetId: binding.assetId, tags: binding.tags, picturePurpose: binding.picturePurpose, pictureBindingId: binding.pictureBindingId, resultSelectionPolicy: binding.resultSelectionPolicy, mediaBinding: binding.mediaBinding, description: binding.description, enabled: binding.enabled, usage: binding.usage, retentionLevel: binding.retentionLevel,
            groupId: binding.groupId, outfitId: binding.outfitId,
        } as H3Ref));
    }
    const buckets = segment.refs;
    const bucketItems = [ ...(buckets?.image || []), ...(buckets?.video || []), ...(buckets?.audio || []) ];
    // Older MCP-written nodes may keep the canonical refs in buckets while
    // persisting an empty refItems array. Treat that empty array as absent;
    // once refItems contains entries it is the canonical ordered list.
    const items = segment.refItems?.length ? segment.refItems : bucketItems;
    const refs = items.filter((item) => item?.url || item?.storageKey).map((item) => ({ ...item, type: inferH3ReferenceMediaType(item as H3Ref & { kind?: H3Ref["type"] }) }));
    return refs.filter((item, index, all) => all.findIndex((other) => sameReferenceEntry(other, item)) === index);
}

export function refsForSegment(segment: H3Segment): H3Ref[] {
    const stored = storedRefsForSegment(segment).map(ensureReferenceIdentity);
    const derived = Object.values(segment.h3CharacterGroups || {}).flatMap(refsFromCharacterGroup).map((ref) => {
        const snapshot = stored.find((old) => old.groupId === ref.groupId && old.type === ref.type && old.outfitId === ref.outfitId);
        // Historical slot IDs/Clip metadata remain compatible; current group owns media and enabled state.
        return snapshot ? { ...snapshot, ...ref, bindingId: snapshot.bindingId || ref.bindingId, assetId: sameRef(snapshot, ref) ? snapshot.assetId || ref.assetId : ref.assetId,
            tags: snapshot.tags || ref.tags, retentionLevel: snapshot.retentionLevel } : ref;
    });
    const ordered = resolveCharacterGroupBindings(stored.map(refToBinding), { ...segment });
    const refs = ordered.filter((binding) => binding.enabled).flatMap((binding) => {
        const ref = binding.groupId
            ? derived.find((item) => item.groupId === binding.groupId && item.outfitId === binding.outfitId && item.type === binding.mediaType)
            : stored.find((item) => item.bindingId === binding.id);
        return ref ? [ref] : [];
    });
    const unique = refs.filter((ref, index) => refs.findIndex((other) => sameReferenceEntry(other, ref)) === index);
    // ordered 已由 resolveCharacterGroupBindings 按别名重排后的 referenceOrder 排好序；
    // 这里不能再用原始 referenceOrder + 派生 bindingId 重排：派生行 id 与保存的 id
    // 不同，查不到位置会全部沉到数组尾，角色组行与普通行顺序错位（Picture 2/3 互换）。
    return unique;
}

/** Ordinary resolved images may follow a live node/catalog cover; the overlay is never persisted or used to number slots. */
export function editableImageDisplayBinding(binding: H3ReferenceBinding) {
    return binding.enabled !== false && inferH3ReferenceMediaType(binding) === "image" && !binding.groupId
        && !["storyboard", "keyframe"].includes(binding.role) && binding.mediaBinding !== "fixed_archive";
}

export function effectiveImageDisplay(project: Record<string, unknown>, segment: H3Segment) {
    const eligible = new Set((segment.referenceBindings || []).filter(editableImageDisplayBinding).map(binding => binding.id));
    const result = new Map<string, Pick<H3Ref, "storageKey" | "url" | "mimeType">>();
    if (!eligible.size) return result;
    // A malformed legacy binding must not take down the canvas while displaying it.
    let compiled: ReturnType<typeof compileReferenceSubmission>;
    try { compiled = compileReferenceSubmission(project, segment); } catch { return result; }
    for (const ref of compiled.references) {
        if (ref.mediaType !== "image" || !eligible.has(ref.id)) continue;
        result.set(ref.id, { storageKey: ref.storageKey, url: ref.url || "", mimeType: ref.mimeType });
    }
    return result;
}

/** Prompt Picture ordinals follow the same storyboard-first order used by H3 submission. */
export function refsForSubmission(segment: H3Segment): H3Ref[] {
    const ordered = orderReferencesForSubmission(
        refsForSegment(segment),
        (segment.storyboardShots || []).map((shot) => String(shot.referenceBindingId || "")).filter(Boolean),
        (ref) => ref.bindingId,
        (ref) => ref.enabled !== false && ref.type === "image" && inferReferenceRole(ref) === "storyboard",
        (ref) => ref.enabled !== false && ref.type === "image" && inferReferenceRole(ref) !== "storyboard" && Boolean(ref.subjectId || ref.groupId),
        segment.referenceOrder,
    );
    return ordered;
}

export function segmentRefsPatch(refs: H3Ref[], previous?: H3Segment): Pick<H3Segment, "referenceBindings" | "refItems" | "refs"> {
    const normalized = refs.filter((ref) => !ref.groupId).map((ref, index) => ensureReferenceIdentity(ref, index));
    return {
        referenceBindings: [
            ...normalized.map(refToBinding),
            ...storedRefsForSegment(previous || { id: "" }).filter((ref) => !ref.groupId && ref.enabled === false
                && !normalized.some((other) => other.bindingId ? other.bindingId === ref.bindingId : sameRef(other, ref)))
                .map((ref, index) => previous?.referenceBindings?.find((binding) => binding.id === ref.bindingId)
                    || refToBinding(ensureReferenceIdentity(ref, normalized.length + index))),
        ],
        refItems: undefined,
        refs: undefined,
    };
}

export function inferReferenceRole(ref: Pick<H3Ref, "name" | "role" | "type">): H3ReferenceRole {
    if (ref.role) return ref.role;
    const text = `${ref.name || ""} ${ref.type || ""}`.toLowerCase();
    if (/色卡|调色|palette|color card/.test(text)) return "palette";
    if (/站位|轴线|blocking|position/.test(text)) return "blocking";
    if (/四视图|三视图|turnaround|character sheet/.test(text)) return "character_turnaround";
    if (/人物|角色|定妆|形象|identity|portrait/.test(text)) return "character_identity";
    if (/分镜|关键帧|storyboard|shot|frame/.test(text)) return "storyboard";
    if (/场景|环境|scene|room/.test(text)) return "scene";
    if (/动作|运动|motion/.test(text)) return "motion_reference";
    if (/声线|配音|voice/.test(text)) return "character_voice";
    if (/音频|音乐|audio|music|sound/.test(text)) return "audio_reference";
    if (/风格|style|look/.test(text)) return "style";
    if (/道具|prop|ticket|phone/.test(text)) return "prop";
    return "other";
}

function refToBinding(ref: H3Ref): H3ReferenceBinding {
    return { id: ref.bindingId!, assetId: ref.assetId!, label: ref.name, role: inferReferenceRole(ref), tags: ref.tags || [], picturePurpose: ref.picturePurpose, pictureBindingId: ref.pictureBindingId, resultSelectionPolicy: ref.resultSelectionPolicy, mediaBinding: ref.mediaBinding, description: ref.description, enabled: ref.enabled !== false, usage: ref.usage || "reference", retentionLevel: ref.retentionLevel, subjectId: ref.subjectId, storyboardSubjectIds: ref.storyboardSubjectIds, mediaType: ref.type, url: ref.url, storageKey: ref.storageKey, mimeType: ref.mimeType, sourceNodeId: ref.nodeId, groupId: ref.groupId, outfitId: ref.outfitId };
}

function ensureReferenceIdentity(ref: H3Ref, index: number): H3Ref {
    const identity = inferReferenceRole(ref) === "scene" && ref.nodeId ? `scene:${ref.nodeId}` : ref.storageKey || ref.url || ref.nodeId || `${ref.name}-${index}`;
    const assetIdentity = ref.mediaBinding === "fixed_archive" ? `fixed-archive:${identity}` : identity;
    return { ...ref, bindingId: ref.bindingId || stableId("binding", `${identity}:${index}`), assetId: ref.assetId || stableId("asset", assetIdentity), role: inferReferenceRole(ref), tags: ref.tags || [], enabled: ref.enabled !== false, usage: ref.usage || "reference" };
}

function stableId(prefix: string, value: string) {
    let hash = 2166136261;
    for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return `${prefix}-${(hash >>> 0).toString(36)}`;
}

export function inferH3ReferenceMediaType(value: { storageKey?: unknown; mediaType?: unknown; type?: unknown; kind?: unknown; mimeType?: unknown; url?: unknown; name?: unknown; label?: unknown }): H3Ref["type"] {
    const storageType = /^(image|video|audio):/i.exec(String(value.storageKey || ""))?.[1]?.toLowerCase();
    if (storageType === "video" || storageType === "audio" || storageType === "image") return storageType;
    return inferRefType([value.mediaType, value.type, value.kind, value.mimeType, value.url, value.name, value.label].filter(Boolean).join(" "));
}

function inferRefType(value: string): H3Ref["type"] {
    return /video|\.(mp4|webm|mov)(?:$|\?)/i.test(value) ? "video" : /audio|\.(mp3|wav|m4a|flac)(?:$|\?)/i.test(value) ? "audio" : "image";
}

/** Mark only newly chosen ordinary archived images. Formal frames and real scene/character sources keep their own binders. */
export function fixedManualArchiveImage(ref: H3Ref, linkedScene = false): H3Ref {
    if (linkedScene || ref.type !== "image" || !ref.storageKey || ref.groupId
        || ["storyboard", "keyframe"].includes(inferReferenceRole(ref))) return ref;
    const { nodeId: _nodeId, assetId: _assetId, pictureBindingId: _picture, resultSelectionPolicy: _resultPolicy, ...image } = ref;
    return { ...image, mediaBinding: "fixed_archive" };
}

/** In a production Clip, only the Shot track creates formal Shot anchors.
 * An image named "分镜" picked or copied into the ordinary reference lane
 * is still usable there, even when another Shot uses the same archived file. */
export function referenceLaneInput(target: H3Segment, ref: H3Ref, linkedScene = false): H3Ref {
    if (target.productionClipProjection?.targetId && ref.type === "image" && !ref.groupId
        && ["storyboard", "keyframe"].includes(inferReferenceRole(ref))) {
        const { bindingId: _oldSlot, storyboardSubjectIds: _frameSubjects, ...image } = ref;
        return fixedManualArchiveImage({ ...image, role: linkedScene ? "scene" : "other", usage: "reference" }, linkedScene);
    }
    return fixedManualArchiveImage(ref, linkedScene);
}

/** An archived file can be used in separate roles or as a first/last frame. */
export function sameReferenceUse(left: H3Ref, right: H3Ref) {
    return left.type === right.type && inferReferenceRole(left) === inferReferenceRole(right)
        && (left.usage || "reference") === (right.usage || "reference")
        && (Boolean(left.storageKey && left.storageKey === right.storageKey)
            || Boolean((left.storageKey || left.url) && (right.storageKey || right.url) && sameRef(left, right)));
}

export function newReferenceCandidates(current: H3Ref[], candidates: H3Ref[]) {
    const accepted: H3Ref[] = [];
    for (const candidate of candidates) {
        if (!current.some(ref => sameReferenceUse(ref, candidate)) && !accepted.some(ref => sameReferenceUse(ref, candidate))) accepted.push(candidate);
    }
    return accepted;
}

export function withSegmentRefs(segment: H3Segment, refs: H3Ref[]): H3Segment {
    const next = { ...segment, ...segmentRefsPatch(refs, segment) };
    return reconcileStoryboardTrack(segment, next);
}

function storyboardRefs(refs: H3Ref[]) {
    return refs.filter((ref) => ref.type === "image" && inferReferenceRole(ref) === "storyboard");
}

function reconcileStoryboardTrack(previous: H3Segment, next: H3Segment): H3Segment {
    const oldRefs = refsForSegment(previous).map((ref, index) => ensureReferenceIdentity(ref, index));
    const nextRefs = refsForSegment(next);
    const oldBoards = storyboardRefs(oldRefs);
    const boards = storyboardRefs(nextRefs);
    if (!boards.length) return { ...next, storyboardModeEnabled: oldBoards.length ? undefined : next.storyboardModeEnabled ?? previous.storyboardModeEnabled, storyboardDurations: {} };

    const durations: Record<string, number> = { ...(next.storyboardDurations || previous.storyboardDurations || {}) };
    const oldIds = new Set(oldBoards.map((ref) => ref.bindingId).filter((id): id is string => Boolean(id)));
    const nextIds = new Set(boards.map((ref) => ref.bindingId).filter((id): id is string => Boolean(id)));
    const validDuration = (id?: string) => id && Number.isFinite(Number(durations[id])) && Number(durations[id]) > 0 ? Number(durations[id]) : 0;

    // 旧数据没有时间分配时，先依照引用顺序平均初始化。
    if (!oldBoards.length && !Object.keys(durations).length) {
        const share = Math.max(0.5, Number(previous.duration || next.duration || 1)) / boards.length;
        for (const ref of boards) if (ref.bindingId) durations[ref.bindingId] = share;
    } else {
        // 被移除或改成普通引用的分镜时长并入相邻分镜；末张并入上一张。
        for (const [index, ref] of oldBoards.entries()) {
            const id = ref.bindingId;
            if (!id || nextIds.has(id)) continue;
            const remaining = oldBoards.slice(index + 1).find((item) => item.bindingId && nextIds.has(item.bindingId))
                || oldBoards.slice(0, index).reverse().find((item) => item.bindingId && nextIds.has(item.bindingId));
            const recipient = remaining?.bindingId;
            if (recipient) durations[recipient] = validDuration(recipient) + validDuration(id);
            delete durations[id];
        }
        // 通过角色编辑/普通 refs 添加的新分镜沿用新增入口语义，与相邻分镜平分时长。
        for (const [index, ref] of boards.entries()) {
            const id = ref.bindingId;
            if (!id || oldIds.has(id) || validDuration(id)) continue;
            const donor = boards.slice(0, index).reverse().find((item) => item.bindingId && validDuration(item.bindingId))
                || boards.slice(index + 1).find((item) => item.bindingId && validDuration(item.bindingId));
            const donorId = donor?.bindingId;
            if (donorId) {
                const half = validDuration(donorId) / 2;
                durations[donorId] = half;
                durations[id] = half;
            }
        }
        // 部分旧数据缺少绑定 ID 时，均分缺失项后再整体按比例归一。
        const missing = boards.filter((ref) => ref.bindingId && !validDuration(ref.bindingId));
        if (missing.length) {
            const assigned = boards.reduce((sum, ref) => sum + validDuration(ref.bindingId), 0);
            const remaining = Math.max(0, Number(previous.duration || next.duration || 1) - assigned);
            for (const ref of missing) if (ref.bindingId) durations[ref.bindingId] = remaining > 0 ? remaining / missing.length : 1;
        }
    }

    const normalized = Object.fromEntries(boards.flatMap((ref) => ref.bindingId ? [[ref.bindingId, validDuration(ref.bindingId) || 1]] : []));
    const sum = Object.values(normalized).reduce((value, duration) => value + duration, 0);
    const targetDuration = Math.max(0.5, Number(next.duration || previous.duration || 1));
    // IEEE-754 rounding can leave a tiny sum error after normalization. Treat
    // sub-microsecond drift as equal so the metadata-normalizing effect settles.
    const ratio = sum > 0 && Math.abs(sum - targetDuration) > 1e-6 ? targetDuration / sum : 1;
    for (const id of Object.keys(normalized)) normalized[id] *= ratio;
    return {
        ...next,
        storyboardModeEnabled: next.storyboardModeEnabled ?? previous.storyboardModeEnabled ?? true,
        storyboardDurations: normalized,
    };
}

// ---- 角色组：拖入角色资产/角色节点时建组，ref 槽里 image/audio ref 都标 groupId ----

/**
 * 用候选素材替换某个引用（画布替换 / 拖入替换）。
 * 沿用被替换引用的 bindingId：引用槽身份不变，分镜轨卡片、时长分配和提示词里的
 * <Picture N> 都留在原位，只换素材本身；候选多于 1 张时其余顺序插在原槽之后。
 * 无可用候选（例如选了已经在本 Clip 里的素材）返回原 segment，由调用方提示。
 */
export function replaceSegmentReference(segment: H3Segment, reference: H3Ref, candidates: H3Ref[], linkedScene = false): H3Segment {
    const current = refsForSegment(segment);
    const oldIndex = current.findIndex((ref) => reference.bindingId ? ref.bindingId === reference.bindingId : sameRef(ref, reference));
    if (oldIndex < 0) return segment;
    const old = current[oldIndex];
    const base = old.groupId
        ? applyCharacterGroupEdits(segment, old.groupId, reference.type === "audio" ? { voiceEnabled: false } : { outfitEnabledById: old.outfitId ? { [old.outfitId]: false } : undefined })
        : segment;
    const baseRefs = refsForSegment(base).filter((ref) => !(old.bindingId ? ref.bindingId === old.bindingId : sameRef(ref, old)));
    // Preserve the storyboard rule: do not fill a storyboard panel from
    // an image already present in this Clip. Other slots compare final use.
    const eligible = inferReferenceRole(old) === "storyboard"
        ? candidates.filter(candidate => !baseRefs.some(ref => sameRef(ref, candidate)))
        : candidates;
    const replacements = newReferenceCandidates(baseRefs, eligible.map(candidate => fixedManualArchiveImage({
            ...candidate,
            role: old.role || candidate.role,
            usage: old.usage || candidate.usage,
            retentionLevel: old.retentionLevel,
            storyboardSubjectIds: old.storyboardSubjectIds || candidate.storyboardSubjectIds,
            enabled: true,
        }, linkedScene)));
    if (!replacements.length) return segment;
    if (old.bindingId) replacements[0] = { ...replacements[0], bindingId: old.bindingId };
    const at = Math.min(oldIndex, baseRefs.length);
    return withSegmentRefs(base, [...baseRefs.slice(0, at), ...replacements, ...baseRefs.slice(at)]);
}

function genGroupId(): string {
    return `cg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function genOutfitId(): string {
    return `of-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function findCharacterGroup(segment: H3Segment, groupId: string): H3CharacterGroup | undefined {
    return segment.h3CharacterGroups?.[groupId];
}

/** 按 characterAssetId 或 characterNodeId 找已有同源角色组；用于重复拖入时复用选择。 */
export function findCharacterGroupBySource(segment: H3Segment, source: { characterAssetId?: string; characterNodeId?: string }): H3CharacterGroup | undefined {
    const groups = segment.h3CharacterGroups;
    if (!groups) return undefined;
    return Object.values(groups).find((group) => (
        (source.characterAssetId && group.characterAssetId === source.characterAssetId)
        || (source.characterNodeId && group.characterNodeId === source.characterNodeId)
    ));
}

function characterGroupCapacity(segment: H3Segment, groupId?: string) {
    const rawMode = String(segment.taskMode || segment.mode || "ref2va");
    const mode = rawMode === "t2v" || rawMode === "i2v" || rawMode === "fl2v" ? rawMode : "ref2va";
    // 图片上限取 H3 真实运行上限（9/3/3，与共享提交契约和 h3-runner 的硬闸门同口径）。
    // 画布槽位可以随便拖，但超出 9 张会在预检/执行期被拒；角色 outfit 必须按剩余容量裁剪，不能给"不限"的假承诺。
    const imageLimit = mode === "t2v" ? 0 : mode === "i2v" ? 1 : mode === "fl2v" ? 2 : H3_RUNTIME_REF_LIMITS.image;
    const audioLimit = mode === "ref2va" ? H3_RUNTIME_REF_LIMITS.audio : 0;
    // 把"其他角色组"也算上：用 h3CharacterGroups 直接汇总每个组的 enabled outfit / audio，避免
    // segment.refItems 在用户清空 / 替换时不一致而把当前 group 误判为超限。
    const groups = segment.h3CharacterGroups || {};
    let otherImages = 0;
    let otherAudios = 0;
    for (const [id, grp] of Object.entries(groups)) {
        if (groupId && id === groupId) continue;
        otherImages += normalizeCharacterGroup(grp).outfitEnabled
            ? grp.outfits.filter((outfit) => outfit.enabled).length
            : 0;
        if (grp.voiceEnabled) otherAudios += 1;
    }
    // 当前 group 之外的 standalone ref（用户手动拖入的非角色 ref）也参与计数
    const standaloneRefs = refsForSegment(segment).filter((ref) => !ref.groupId);
    otherImages += standaloneRefs.filter((ref) => ref.type === "image").length;
    otherAudios += standaloneRefs.filter((ref) => ref.type === "audio").length;
    return {
        images: Math.max(0, imageLimit - otherImages),
        voice: otherAudios < audioLimit,
    };
}

function normalizeCharacterGroup(group: H3CharacterGroup): H3CharacterGroup {
    return { ...group, outfitEnabled: group.outfitEnabled ?? group.outfits.some((outfit) => outfit.enabled) };
}

function fitCharacterGroupToCapacity(segment: H3Segment, group: H3CharacterGroup): H3CharacterGroup {
    const normalized = normalizeCharacterGroup(group);
    const capacity = characterGroupCapacity(segment, normalized.id);
    let imagesLeft = capacity.images;
    return {
        ...normalized,
        outfitEnabled: normalized.outfitEnabled && normalized.outfits.length > 0 && capacity.images > 0,
        outfits: normalized.outfits.map((outfit) => {
            if (!normalized.outfitEnabled || !outfit.enabled) return outfit;
            if (imagesLeft <= 0) return { ...outfit, enabled: false };
            imagesLeft -= 1;
            return outfit;
        }),
        voiceEnabled: Boolean(normalized.voice) && normalized.voiceEnabled && capacity.voice,
    };
}

/** 从一个角色组派生当前应在 ref 槽里的 refs：每张 enabled outfit 拆为 image ref，voiceEnabled 时 voice 拆为 audio ref。 */
export function refsFromCharacterGroup(group: H3CharacterGroup): H3Ref[] {
    const normalized = normalizeCharacterGroup(group);
    const bindings = characterGroupBindings({ ...normalized,
        outfits: normalized.outfitEnabled ? normalized.outfits.map((outfit) => ({ ...outfit, role: outfit.role || "character_turnaround" })) : [],
    });
    return bindings.map((binding) => ({
        url: binding.url || "", type: binding.mediaType || "image", name: binding.label,
        storageKey: binding.storageKey, mimeType: binding.mimeType, nodeId: binding.sourceNodeId,
        role: binding.role, picturePurpose: binding.picturePurpose, pictureBindingId: binding.pictureBindingId, resultSelectionPolicy: binding.resultSelectionPolicy, mediaBinding: binding.mediaBinding, subjectId: binding.subjectId, groupId: binding.groupId, outfitId: binding.outfitId,
        bindingId: binding.id, assetId: binding.assetId, tags: binding.tags, enabled: binding.enabled, usage: binding.usage,
    }));
}

export function setSegmentCharacterGroups(segment: H3Segment, groups: Record<string, H3CharacterGroup>): H3Segment {
    return reconcileStoryboardTrack(segment, { ...segment, h3CharacterGroups: groups });
}

type CharacterOutfitInput = { url: string; name: string; storageKey?: string; mimeType?: string; role?: H3ReferenceRole };

type UpsertCharacterGroupInput = {
    characterName: string;
    characterAssetId?: string;
    characterNodeId?: string;
    subjectId?: string;
    outfits: CharacterOutfitInput[];
    /** 只表达当前 Clip 的选择，不是服装目录。 */
    selectedOutfitKeys?: string[];
    voice?: H3CharacterVoice;
    defaultVoiceEnabled?: boolean;
    /** 角色主图索引（来自 character 节点 metadata.characterPrimaryIndex）。
     * 新建（无 existing）且未传 selectedOutfitKeys 时，自动按主图作为唯一启用服装。
     * 存量 group 的 enabled 状态完全不动。 */
    characterPrimaryIndex?: number;
};

function outfitKey(outfit: Pick<CharacterOutfitInput, "storageKey" | "url">) {
    return outfit.storageKey || outfit.url;
}

function mergeOutfitCatalog(existing: H3CharacterOutfit[], incoming: CharacterOutfitInput[], selectedOutfitKeys?: string[]) {
    const incomingByKey = new Map(incoming.map((item) => [outfitKey(item), item]));
    const existingByKey = new Map(existing.map((item) => [outfitKey(item), item]));
    const orderedKeys = [
        ...incoming.map(outfitKey),
        ...existing.map(outfitKey).filter((key) => !incomingByKey.has(key)),
    ];
    return orderedKeys.map((key) => {
        const item = incomingByKey.get(key);
        const previous = existingByKey.get(key);
        if (!item && previous) return previous;
        if (!item) throw new Error(`角色服装目录项不存在:${key}`);
        const selected = selectedOutfitKeys ? selectedOutfitKeys.includes(key) : undefined;
        return {
            id: previous?.id || genOutfitId(),
            url: item.url,
            name: item.name,
            storageKey: item.storageKey,
            mimeType: item.mimeType,
            role: item.role || previous?.role || "character_turnaround",
            enabled: selected ?? previous?.enabled ?? true,
        };
    });
}

/** 登记一个角色组：outfits 是完整源目录，selectedOutfitKeys 只修改当前 Clip 的启用状态。
 * 新建（无 existing）且未传 selectedOutfitKeys 时，如果带 characterPrimaryIndex，则按主图作为唯一启用服装；
 * 否则保持原行为：所有 outfit 都 enabled（存量选过的都传 selectedOutfitKeys）。 */
export function upsertCharacterGroup(segment: H3Segment, input: UpsertCharacterGroupInput): H3Segment {
    if (!input.characterNodeId) throw new Error("角色组必须绑定已有 characterNodeId");
    if (!input.outfits.length && !input.voice) throw new Error(`角色 ${input.characterName || input.characterNodeId} 缺少服装目录和声线`);
    const existing = findCharacterGroupBySource(segment, input);
    const groups = { ...(segment.h3CharacterGroups || {}) };
    // 新建路径：未传 selectedOutfitKeys 时按主图默认只勾一套服装（characterPrimaryIndex）。
    const isCreating = !existing;
    const selectionExplicit = Array.isArray(input.selectedOutfitKeys);
    let nextSelectedOutfitKeys = input.selectedOutfitKeys;
    if (isCreating && !selectionExplicit && Number.isFinite(input.characterPrimaryIndex)) {
        const idx = Math.min(Math.max(Math.floor(input.characterPrimaryIndex!), 0), Math.max(input.outfits.length - 1, 0));
        const primaryOutfit = input.outfits[idx];
        if (primaryOutfit) {
            const key = outfitKey(primaryOutfit);
            if (key) nextSelectedOutfitKeys = [key];
        }
    }
    if (existing) {
        // 同源角色默认合并目录：即使调用方只带当前选择，也不能删除历史目录项。
        const nextOutfits = mergeOutfitCatalog(existing.outfits, input.outfits, input.selectedOutfitKeys);
        const nextVoice = input.voice || existing.voice;
        const nextGroup = fitCharacterGroupToCapacity(segment, {
            ...existing,
            characterName: input.characterName || existing.characterName,
            characterAssetId: input.characterAssetId || existing.characterAssetId,
            characterNodeId: input.characterNodeId,
            subjectId: input.subjectId || existing.subjectId || input.characterNodeId,
            voice: nextVoice,
            outfits: nextOutfits,
            outfitEnabled: nextOutfits.length > 0 && (existing.outfitEnabled ?? nextOutfits.some((outfit) => outfit.enabled)),
            voiceEnabled: nextVoice ? (existing.voice ? existing.voiceEnabled : (input.defaultVoiceEnabled ?? true)) : false,
        });
        groups[existing.id] = nextGroup;
        return setSegmentCharacterGroups(segment, groups);
    }
    const id = genGroupId();
    const nextGroup = fitCharacterGroupToCapacity(segment, {
        id,
        characterName: input.characterName,
        characterAssetId: input.characterAssetId,
        characterNodeId: input.characterNodeId,
        subjectId: input.subjectId || input.characterNodeId,
        voice: input.voice,
        outfits: mergeOutfitCatalog([], input.outfits, nextSelectedOutfitKeys),
        outfitEnabled: input.outfits.length > 0 && (nextSelectedOutfitKeys
            ? nextSelectedOutfitKeys.some((key) => input.outfits.some((outfit) => outfitKey(outfit) === key))
            : Number.isFinite(input.characterPrimaryIndex)
                ? input.outfits.some((_, index) => index === Math.floor(input.characterPrimaryIndex!))
                : true),
        voiceEnabled: input.voice ? (input.defaultVoiceEnabled ?? true) : false,
    });
    groups[id] = nextGroup;
    return setSegmentCharacterGroups(segment, groups);
}

/** 用源角色节点的完整目录刷新已绑定角色组，保留仍存在服装的选择状态和稳定 ID。 */
export function syncCharacterGroupFromSource(
    segment: H3Segment,
    groupId: string,
    source: { characterName: string; characterAssetId?: string; characterNodeId: string; characterPrimaryIndex?: number; outfits: CharacterOutfitInput[]; voice?: H3CharacterVoice },
): H3Segment {
    const existing = segment.h3CharacterGroups?.[groupId];
    if (!existing || existing.characterNodeId !== source.characterNodeId) return segment;
    const nextGroup = syncH3CharacterGroupSource(existing, source);
    if (!nextGroup) return removeCharacterGroup(segment, groupId);
    if (nextGroup === existing) return segment;
    return setSegmentCharacterGroups(segment, { ...(segment.h3CharacterGroups || {}), [groupId]: nextGroup });
}

/** 原图片就地转为角色后，把同源图片引用接入角色组，保留 Clip 的绑定与顺序。 */
export function promoteCharacterSourceReferences(segment: H3Segment, source: UpsertCharacterGroupInput): H3Segment {
    if (!source.characterNodeId) return segment;
    const refs = refsForSegment(segment);
    const matches = refs.flatMap((ref, index) => {
        if (ref.groupId || ref.nodeId !== source.characterNodeId || ref.type !== "image") return [];
        // 已明确指定的分镜、场景等职责仍属于当前 Clip，不能因源节点类型变化而覆盖。
        if (!["other", "character_identity", "character_turnaround"].includes(inferReferenceRole(ref))) return [];
        const outfitIndex = source.outfits.findIndex((outfit) => sameRef(ref, { ...outfit, type: "image", name: outfit.name }));
        return outfitIndex < 0 ? [] : [{ ref, index, outfitIndex }];
    });
    if (!matches.length) return segment;
    const existing = findCharacterGroupBySource(segment, source);
    const groupId = existing?.id || genGroupId();
    const outfits = source.outfits.map((outfit, index) => {
        const previous = existing?.outfits.find((item) => outfitKey(item) === outfitKey(outfit));
        return { ...outfit, id: previous?.id || genOutfitId(), enabled: previous?.enabled || matches.some((match) => match.outfitIndex === index) };
    });
    const group: H3CharacterGroup = {
        ...existing, id: groupId, characterName: source.characterName,
        characterNodeId: source.characterNodeId, characterAssetId: source.characterAssetId,
        subjectId: existing?.subjectId || source.characterNodeId, outfits, outfitEnabled: true,
        voice: source.voice, voiceEnabled: existing?.voiceEnabled ?? false,
    };
    const nextRefs = refs.map((ref, index) => {
        const match = matches.find((item) => item.index === index);
        if (!match) return ref;
        const outfit = outfits[match.outfitIndex];
        return { ...ref, name: `${source.characterName} · ${outfit.name}`, groupId, outfitId: outfit.id,
            subjectId: group.subjectId, role: inferReferenceRole(ref) === "other" ? outfit.role || "character_turnaround" : ref.role };
    });
    const next = withSegmentRefs({ ...segment, h3CharacterGroups: { ...segment.h3CharacterGroups, [groupId]: group } }, nextRefs);
    // refsForSegment 是启用引用的视图；转换不能丢掉用户保留但禁用的绑定。
    if (segment.referenceBindings?.length) {
        const updated = new Map(nextRefs.map((ref, index) => [ref.bindingId, refToBinding(ensureReferenceIdentity(ref, index))]));
        next.referenceBindings = segment.referenceBindings.map((binding) => updated.get(binding.id) || binding);
    }
    return next;
}

export function removeCharacterGroup(segment: H3Segment, groupId: string): H3Segment {
    const groups = { ...(segment.h3CharacterGroups || {}) };
    if (!groups[groupId]) return segment;
    delete groups[groupId];
    return setSegmentCharacterGroups(segment, groups);
}

/** 在 modal 里编辑后整体写回：outfit.enabled 与 voiceEnabled 变更。 */
export function applyCharacterGroupEdits(segment: H3Segment, groupId: string, patch: H3CharacterGroupEditPatch): H3Segment {
    const group = segment.h3CharacterGroups?.[groupId];
    if (!group) return segment;
    const outfitEnabled = patch.outfitEnabled ?? (patch.outfitEnabledById
        ? group.outfits.some((outfit) => patch.outfitEnabledById?.[outfit.id] ?? outfit.enabled)
        : group.outfitEnabled);
    const nextGroup = fitCharacterGroupToCapacity(segment, {
        ...group,
        outfits: patch.outfitEnabledById ? group.outfits.map((outfit) => ({
            ...outfit,
            enabled: patch.outfitEnabledById?.[outfit.id] ?? outfit.enabled,
        })) : group.outfits,
        outfitEnabled: group.outfits.length > 0 && outfitEnabled,
        voiceEnabled: patch.voiceEnabled ?? group.voiceEnabled,
    });
    // Disabled groups retain their catalog so both switches can be re-enabled.
    return setSegmentCharacterGroups(segment, { ...(segment.h3CharacterGroups || {}), [groupId]: nextGroup });
}

type ProductionLookSource = {
    characterName: string;
    characterAssetId?: string;
    characterNodeId: string;
    outfits: Array<{ url: string; name: string; storageKey?: string; mimeType?: string; role?: H3ReferenceRole }>;
};

/**
 * 正式制作段的人物 ref 没有 groupId（后端投影是独立绑定，h3CharacterGroups 也可能为空）。
 * 双击造型时从角色节点 characterImages 现场派生一个「仅用于弹窗展示」的组：不写 segment、
 * 不进持久状态、不带声线（声线走 autoVoice/voiceOverrides，不进本弹窗）。勾选状态按当前 Clip
 * 实际存在且启用的同 storageKey/url 图片绑定派生。造型真值回写走 set_segment_subject_look op。
 */
export function deriveProductionLookGroup(source: ProductionLookSource, segment: H3Segment | undefined, currentRef: H3Ref): H3CharacterGroup {
    const presentKeys = new Set(
        (segment ? refsForSegment(segment) : [])
            .filter((ref) => ref.type === "image" && ref.enabled !== false)
            .map((ref) => ref.storageKey || ref.url)
            .filter((key): key is string => Boolean(key)),
    );
    const currentKey = currentRef.storageKey || currentRef.url;
    const outfits: H3CharacterOutfit[] = source.outfits.map((outfit, index) => {
        const key = outfit.storageKey || outfit.url;
        return {
            id: outfit.storageKey || key || `look-${index}`,
            url: outfit.url,
            name: outfit.name,
            ...(outfit.storageKey ? { storageKey: outfit.storageKey } : {}),
            ...(outfit.mimeType ? { mimeType: outfit.mimeType } : {}),
            ...(outfit.role ? { role: outfit.role } : {}),
            enabled: Boolean(key && (presentKeys.has(key) || key === currentKey)),
        };
    });
    return {
        id: `derived:${source.characterNodeId}`,
        characterName: source.characterName,
        ...(source.characterAssetId ? { characterAssetId: source.characterAssetId } : {}),
        characterNodeId: source.characterNodeId,
        subjectId: currentRef.subjectId || source.characterNodeId,
        outfits,
        outfitEnabled: outfits.some((outfit) => outfit.enabled),
        voiceEnabled: false,
    };
}

/**
 * 正式制作段派生造型弹窗的应用语义。后端 set_segment_subject_look 把本段该角色显式切到
 * 「某一套」造型（单 look 覆写 shot.subject_usages），而弹窗是多选 Checkbox：从勾选集合里取
 * 相对当前 ref 新选中的那一套。全部取消不支持（后端没有清除显式选择的 op，恢复自动要去制作台）。
 * 返回 null 表示没有相对当前套的变化（不回写）。
 */
export function resolveProductionLookChange(
    patch: H3CharacterGroupEditPatch | undefined,
    currentStorageKey: string,
): { storageKey: string; fromStorageKey: string } | { cleared: true } | null {
    if (!patch?.outfitEnabledById) return null;
    const enabledKeys = Object.entries(patch.outfitEnabledById)
        .filter(([, checked]) => checked)
        .map(([id]) => id);
    if (!enabledKeys.length) return { cleared: true };
    const target = enabledKeys.find((key) => key !== currentStorageKey);
    if (!target) return null;
    return { storageKey: target, fromStorageKey: currentStorageKey };
}

/** 通过 ref 在 ref 槽里的 groupId/outfitId 找到所属角色组。 */
export function findGroupForRef(segment: H3Segment, ref: H3Ref): H3CharacterGroup | undefined {
    if (!ref.groupId) return undefined;
    return segment.h3CharacterGroups?.[ref.groupId];
}

export function resultUrl(value: unknown) {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return "";
    const item = value as Record<string, unknown>;
    return String(item.url || item.video_url || item.content || item.localUrl || "");
}

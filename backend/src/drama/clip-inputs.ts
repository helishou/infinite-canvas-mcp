import { segmentLookBaselines, shotOutfits } from "./shot-outfits.js";
import { referencePolicyMediaKey } from "./reference-policy-media.js";
import { storyboardImageEnabled } from "./storyboard-media.js";
import { matchesSourceClipTiming, sourceClipTiming, timedStoryboardSlots } from "./clip-timing.js";
import { mergeDirectorInput } from "./input-merge.js";
import { mergeAutoReferenceBindings } from "./auto-reference-bindings.js";
import { deriveSegmentReferenceBindings, roleForPicturePurposes, nameForPicturePurposes } from "./segment-reference-bindings.js";
import { entityStorageMap } from "./reference-storage.js";
import { hasExecutableH3Prompt, inputHash } from "./canvas-inputs.js";
import { outgoingDirectorBoundary } from "@basketikun/canvas-agent/drama/production-validation";
import { isH3StyleTemplateId } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import { BASE_H3_NODE_METADATA, createH3NodeMetadata } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { canonicalH3TaskMode, resolveH3Runtime, H3_PARAM_KEYS } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import crypto from "node:crypto";
import { currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";
import { buildCharacterGroupFromExistingNode } from "@basketikun/canvas-agent/plugins/minimax-h3/character-groups";
import { matchChapterLookIndex } from "@basketikun/canvas-agent/canvas/character-image-selection";
import { characterGroupBindings, findCharacterGroupTwin, inferReferenceRole, isClipStoryboardFrame, stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
import { deriveAutoVoiceGroupIds, deriveVoiceCandidates, buildVoiceReferenceNotes, normalizeVoiceOverrides, applyVoiceOverridesToGroups } from "./auto-voice.js";
import { effectiveAudioLimit, type MaxAudiosResolver, defaultMaxAudiosResolver } from "../canvas/model-audio-capability.js";
import { ensurePictureTagsForBindings, withoutGeneratedLegend } from "./picture-legend.js";
import { assertReferenceCompilation, compileReferenceSubmission, referencePromptEditPatch, mapH3PromptOutsideDialogue, noDialogue } from "@basketikun/canvas-agent/reference-contract";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import { normalizeTaskMode } from "../canvas/h3-run-input.js";
import { canonicalProduction, isSubjectPromptAssembly, productionSceneEntries, shotStoryboardKeyframe, promptSourceMapSchema, pictureBindingPurposes, resolveSubjectPictureBindingIds, type EpisodeProductionData, type ProductionLayoutPlan } from "@basketikun/canvas-agent/drama/production-contract";
import { directorArtifact } from "./director.js";
import type { SharedSubjectPictureMedia } from "./shared-subject-picture.js";
import { productionNodePosition } from "./production-layout-geometry.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
const stableId = (kind: string, ...parts: string[]) => `${kind}-${crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
const object = (value: any): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value : {};

/** A live outfit/voice ID can own an ordered slot without a persisted binding
 * snapshot. Keep only IDs backed by the current Clip; never create group rows. */
export function clipReferenceOrder(requested: Iterable<string>, stored: Iterable<string>, groups: unknown) {
    const ordinary = new Set(stored);
    const active = new Set(ordinary);
    for (const group of Object.values(object(groups))) {
        for (const binding of characterGroupBindings(object(group))) active.add(binding.id);
    }
    return [...new Set([...requested, ...ordinary])].filter(id => active.has(id));
}

export { referencePolicyMediaKey } from "./reference-policy-media.js";

/**
 * 段级参考图策略从真值（director.source.segments[].referenceOverrides）投影到 H3 Clip。
 * 单一数据源口径：段参考绑定只有一份权威清单 —— director.source.shots 的结构化引用
 * 自动派生（deriveSegmentReferenceBindings），加上 referenceOverrides 的用户覆写
 * （additions/excluded/order/disabled）。每条写画布的投影路径（编译产物、源稿直投、
 * 空段继承、自动补绑、prompts、审计）都必须先过这个函数再落画布，禁止任何路径直接把
 * 派生结果写回画布——那是第二份数据源，也是删图复活/替换无效的根因
 * （excluded 只在编译投影入口生效、其余入口绕过照样复活）。纯函数，就地更新
 * segment.referenceBindings/referenceOrder 后返回同一对象。
 * 重排/启停编译已产出的绑定身份；excluded 是画布手工删除的派生绑定，投影时必须真正过滤掉，
 * 否则每次 prepare 都会把已删的场景/角色图派生回来（实测：删 Picture 1 后 prepare 投影复活）。
 * 排除按归档键和原用途匹配：同一素材作为首尾帧、场景、构图等不同用途不会彼此误删。
 * 不用 assetId/binding id 代替媒体身份：同资产换图或重投影后，旧图排除、新图保留。
 * auto 且无新增/排除时不干预自动派生。order/disabled 是 H3 Clip 上稳定的 binding ID；
 * 未列入 order 的绑定保持原相对顺序排在末尾。
 */
export function applySegmentReferenceOverrides(segment: Record<string, any>, sourceSegments: unknown, targetId: string, groups = segment.h3CharacterGroups): Record<string, any> {
    const policy = object((Array.isArray(sourceSegments) ? sourceSegments : [])
        .map(object)
        .find(item => String(item.id || "") === String(targetId))?.referenceOverrides);
    if (!Array.isArray(segment.referenceBindings)) return segment;
    const additions = (Array.isArray(policy.additions) ? policy.additions : []).map(object);
    const excluded = (Array.isArray(policy.excluded) ? policy.excluded : []).map(object);
    // auto 且无新增/排除时完全不干预（既有契约：自动派生不改写排序/启停）。
    if (policy.mode !== "manual" && !additions.length && !excluded.length) return segment;
    const excludedKeys = new Set(excluded.map(referencePolicyMediaKey).filter(Boolean));
    // Before scoped exclusions were persisted, the archived key alone addressed
    // an ordinary reference. Do not apply those legacy entries to anchors or
    // structured Subject pictures, which have their own independent identities.
    const legacyOrdinary = new Set(excluded.filter(row => Object.keys(row).every(key => key === "storageKey"))
        .map(row => String(row.storageKey || "").trim()).filter(Boolean));
    const isExcluded = (binding: Record<string, any>) => excludedKeys.has(referencePolicyMediaKey(binding))
        || (legacyOrdinary.has(String(binding.storageKey || "").trim()) && !binding.subjectId && !binding.pictureBindingId
            && !["first_frame", "last_frame"].includes(String(binding.usage))
            && !["storyboard", "keyframe", "continuity_anchor"].includes(inferReferenceRole(binding)));
    // A saved manual addition replaces a projected row with the same stable
    // ID. Otherwise the old canvas row could win and reappear on prepare.
    const authored = additions.filter(binding => binding.id && referencePolicyMediaKey(binding) && !isExcluded(binding));
    const authoredById = new Map(authored.map(binding => [String(binding.id), binding]));
    const projected = (segment.referenceBindings as Array<Record<string, any>>).map(object)
        .map(binding => authoredById.get(String(binding.id || "")) ?? binding)
        .filter(binding => !isExcluded(binding));
    const seenIds = new Set(projected.map(binding => String(binding.id || "")));
    const seenUses = new Set(projected.map(referencePolicyMediaKey));
    const appended = authored.filter(binding => {
        const id = String(binding.id), use = referencePolicyMediaKey(binding);
        if (seenIds.has(id) || seenUses.has(use)) return false;
        seenIds.add(id);
        seenUses.add(use);
        return true;
    });
    const kept = [...projected, ...appended];
    // Manual policies predating formal Subject pictures address a derived slot by
    // hash(Clip,asset). Translate that ID only while the live asset has exactly one
    // formal slot. The new IDs themselves must remain stable as users add other looks.
    const legacySlots = new Map<string, string | undefined>();
    const currentIds = new Set(kept.map(binding => String(binding.id || "")));
    if (policy.mode === "manual") for (const binding of kept) {
        if (!binding.assetId) continue;
        const legacy = stableReferenceId("binding", `${targetId}:${binding.assetId}`);
        legacySlots.set(legacy, !legacySlots.has(legacy) && binding.subjectId && binding.pictureBindingId
            ? String(binding.id || "") : undefined);
    }
    const liveId = (value: unknown) => {
        const id = String(value);
        return currentIds.has(id) ? id : legacySlots.get(id) || id;
    };
    const disabled = new Set(policy.mode === "manual" ? (Array.isArray(policy.disabled) ? policy.disabled : []).map(liveId) : []);
    const position = new Map(policy.mode === "manual" ? (Array.isArray(policy.order) ? policy.order : []).map(liveId).map((id, index) => [id, index]) : []);
    const bindings: Array<Record<string, any>> = kept.map(binding => ({
        ...binding,
        enabled: policy.mode === "manual" ? !disabled.has(String(binding.id || "")) : binding.enabled !== false,
    }));
    // V8 的 Array.prototype.sort 稳定，未列入 order 的绑定按原有相对顺序追加到末尾。
    if (policy.mode === "manual") {
        bindings.sort((a, b) => (position.get(String(a.id || "")) ?? Number.MAX_SAFE_INTEGER) - (position.get(String(b.id || "")) ?? Number.MAX_SAFE_INTEGER));
    }
    segment.referenceBindings = bindings;
    if (policy.mode === "manual" || appended.length || excluded.length) {
        segment.referenceOrder = clipReferenceOrder(position.keys(), bindings.map(binding => String(binding.id || "")).filter(Boolean), groups);
    }
    return segment;
}
export type ReferenceSync = { targetId: string; status: "ready" | "blocked"; referenceCount: number; inputHash?: string; projected?: boolean; diagnostics: Array<{ code: string; message: string }> };
export const REGROUPED_CLIP_ARCHIVE_LABEL = "Clip 重组：保留原视频和历史结果";
export const CLIP_PROJECTION_FIELDS = ["sourceShotId", "title", "duration", "taskMode", "prompt", "referenceBindings", "referenceOrder", "tailFrameContinuation", "motionContextEnabled", "videoContinuation", "directorEngine", "directorSourceHash", "styleTemplateId", "h3CharacterGroups", "storyboardShots", "aspectRatio", "modelName", "audioReferenceMode", "autoVoiceGroupIds", "voiceReferenceNotes", "voiceOverrides"];
const ACTIVE_H3_SEGMENT_STATUSES = new Set(["pending", "queued", "loading", "running", "generating", "awaiting_confirmation", "awaiting_review", "paused", "cancelling"]);
const TERMINAL_H3_SEGMENT_STATUSES = new Set(["idle", "success", "succeeded", "failed", "error", "cancelled", "canceled", "complete", "completed"]);
type SharedClipImage = { storageKey?: string; url?: string; mimeType?: string; name?: string; bindingId?: string };
function hasActiveH3SegmentTask(segment: Record<string, any>) {
    const status = String(segment.status || "").toLowerCase();
    if (ACTIVE_H3_SEGMENT_STATUSES.has(status)) return true;
    const hasTaskState = Boolean(segment.runtimeTaskId || segment.taskId || segment.parentTaskId || segment.runtimeRunId) || Number(segment.progress || 0) > 0;
    return hasTaskState && !TERMINAL_H3_SEGMENT_STATUSES.has(status);
}
function normalizeProjectedReferenceRoles(value: unknown) {
    return Array.isArray(value) ? value.map(item => {
        const reference = object(item), role = String(reference.role || "");
        const normalized: Record<string, any> = { ...reference, ...(role === "character_identity" ? { role: "identity" } : role === "audio_reference" ? { role: "source_audio" } : {}) };
        // H3 stores generated asset IDs under a display-local namespace. The
        // source node plus storage key identifies the actual media across that
        // adapter boundary, so its generated assetId alias is not a user edit.
        delete normalized.assetId;
        return normalized;
    }) : value;
}

function enabledImageBindings(value: unknown) {
    return Array.isArray(value) ? value.map(object).filter(binding => binding.enabled !== false
        && (String(binding.mediaType || "image") === "image")) : [];
}

/** Slot identity outranks a physical-media match. Source aliases can witness a
 * reminted legacy row, but cannot transfer its citation to another known owner,
 * purpose, or temporal anchor. */
function referenceBindingMatchRank(left: Record<string, any>, right: Record<string, any>) {
    const field = (row: Record<string, any>, key: string) => String(row[key] || "").trim();
    const role = (row: Record<string, any>) => {
        const value = field(row, "role");
        if (["identity", "character", "character_identity", "character_turnaround"].includes(value)) return "character";
        if (value === "environment") return "scene";
        if (value === "keyframe") return "storyboard";
        return ["other", "reference"].includes(value) ? "" : value;
    };
    for (const key of ["subjectId", "pictureBindingId", "sourceProjectId", "mediaType", "retentionLevel"]) {
        if (field(left, key) && field(right, key) && field(left, key) !== field(right, key)) return 0;
    }
    if ((left.usage || "reference") !== (right.usage || "reference")) return 0;
    if (role(left) && role(right) && role(left) !== role(right)) return 0;
    const purposes = (row: Record<string, any>) => Array.isArray(row.picturePurpose)
        ? [...new Set(row.picturePurpose.map(String))].sort().join("|") : "";
    if (purposes(left) && purposes(right) && purposes(left) !== purposes(right)) return 0;
    const leftId = field(left, "id") || field(left, "bindingId"), rightId = field(right, "id") || field(right, "bindingId");
    if (leftId && leftId === rightId) return 3;
    const leftPicture = field(left, "pictureBindingId"), rightPicture = field(right, "pictureBindingId");
    if (leftPicture && leftPicture === rightPicture && field(left, "subjectId")
        && field(left, "subjectId") === field(right, "subjectId")) return 2;
    const leftAssetId = field(left, "assetId"), rightAssetId = field(right, "assetId");
    const leftNodeId = field(left, "sourceNodeId") || field(left, "nodeId"), rightNodeId = field(right, "sourceNodeId") || field(right, "nodeId");
    const leftMedia = field(left, "storageKey") || field(left, "url"), rightMedia = field(right, "storageKey") || field(right, "url");
    if (!leftMedia || leftMedia !== rightMedia || (leftNodeId && rightNodeId && leftNodeId !== rightNodeId)) return 0;
    return (leftAssetId && leftAssetId === rightAssetId) || (leftNodeId && leftNodeId === rightNodeId) ? 1 : 0;
}
function referenceBindingMatch(left: Record<string, any>, right: Record<string, any>) {
    return referenceBindingMatchRank(left, right) > 0;
}

/** Resolve the strongest unique candidate; a weaker alias must never make an
 * exact match ambiguous. A tie at the strongest level remains unresolved. */
function uniqueReferenceMatch(binding: Record<string, any>, candidates: Array<Record<string, any>>) {
    const id = String(binding.id || binding.bindingId || "").trim();
    const exact = id ? candidates.flatMap((candidate, index) => String(candidate.id || candidate.bindingId || "").trim() === id ? [index] : []) : [];
    // A conflicting exact ID is a corrupt mapping, not permission to fall back
    // to a different same-image slot.
    if (exact.length) return exact.length === 1 && referenceBindingMatchRank(binding, candidates[exact[0]]) === 3
        ? exact[0] : undefined;
    let bestRank = 0, bestIndex: number | undefined;
    candidates.forEach((candidate, index) => {
        const rank = referenceBindingMatchRank(binding, candidate);
        if (rank > bestRank) { bestRank = rank; bestIndex = index; }
        else if (rank && rank === bestRank) bestIndex = undefined;
    });
    return bestIndex;
}

/**
 * Remap authored ordinals against committed bindings. The dispatch-only scene
 * deduplication and storyboard sheet remapping still happen at submission.
 */
export function remapEditedClipPictureTags(project: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>) {
    const prompt = typeof previous.prompt === "string" ? previous.prompt : "";
    if (!/<(?:Picture|Subject)\s+\d+>/iu.test(prompt)) return prompt;
    // Use editable ordinals only. Derived scene sheets and injected outfit text
    // belong in the dispatched request, never in the user's stored draft.
    const beforeMap = compileReferenceSubmission(project, previous);
    const afterMap = compileReferenceSubmission(project, { ...next, prompt: "" });
    const pictures = (resolution: typeof beforeMap) => resolution.references.filter(ref => ref.mediaType === "image").map(ref => ref.id);
    const before = pictures(beforeMap), after = pictures(afterMap);
    // A projection may replace a physical row without changing the formal
    // Subject picture. Match only a unique, unchanged media/semantic identity.
    const formalPictures = (resolution: typeof beforeMap) => {
        const byKey = new Map<string, string[]>();
        for (const ref of resolution.references) {
            if (ref.mediaType !== "image" || !ref.pictureBindingId) continue;
            const owner = resolution.subjectMap.find(row => row.pictures.includes(ref.ordinal));
            const media = ref.storageKey || ref.url;
            if (!owner || !media) continue;
            const key = JSON.stringify([owner.id, ref.pictureBindingId, media, ref.role, ref.usage,
                ref.retentionLevel, [...(ref.picturePurpose || [])].sort()]);
            const ids = byKey.get(key) || [];
            ids.push(ref.id);
            byKey.set(key, ids);
        }
        return byKey;
    };
    const formal = Boolean(object(previous.productionClipProjection).targetId);
    const reminted = new Map<string, string>();
    if (formal && before.some(id => !after.includes(id))) {
        const newPictures = formalPictures(afterMap), priorIds = new Set(before), liveIds = new Set(after);
        for (const [key, oldIds] of formalPictures(beforeMap)) {
            const newIds = newPictures.get(key);
            if (oldIds.length === 1 && newIds?.length === 1 && !liveIds.has(oldIds[0]) && !priorIds.has(newIds[0])) {
                reminted.set(oldIds[0], newIds[0]);
            }
        }
    }
    const changedSubjects = formal && JSON.stringify(beforeMap.subjectMap.map(row => row.id)) !== JSON.stringify(afterMap.subjectMap.map(row => row.id));
    // A replacement can keep every binding ID and ordinal while transferring
    // a cited picture to a different Subject. Compare owners, not image bytes:
    // changing the donor image is valid if its wearer remains the same.
    if (formal && beforeMap.authoredReferencePrompt !== undefined) {
        const cited = new Set([...noDialogue(beforeMap.authoredReferencePrompt).matchAll(/<Picture\s+(\d+)>/giu)].map(match => Number(match[1])));
        const nextSlots = new Map(after.map((id, index) => [id, index + 1]));
        for (const ordinal of cited) {
            const id = before[ordinal - 1], nextSlot = nextSlots.get(reminted.get(id) || id);
            if (!nextSlot) continue; // The removal check below reports a disappeared binding.
            const owner = beforeMap.subjectMap.find(row => row.pictures.includes(ordinal));
            const nextOwner = afterMap.subjectMap.find(row => row.pictures.includes(nextSlot));
            if (owner && owner.id !== nextOwner?.id) {
                throw Object.assign(new Error(`CLIP_PICTURE_CONFLICT: ${owner.name} 的 <Picture ${ordinal}>（${id}）在替换后${nextOwner ? "属于" + nextOwner.name : "不再绑定该主体"}；请先修正正文中的该引用`),
                    { code: "CLIP_PICTURE_CONFLICT", bindingId: id, picture: ordinal, subjectId: owner.id });
            }
        }
    }
    if (!changedSubjects && before.length === after.length && before.every((id, i) => id === after[i])) return prompt;
    const clash = beforeMap.issues.find(issue => issue.code === "prompt_subject_reference_conflict" || issue.code === "shot_outfit_directive_conflict");
    if (formal && clash) throw Object.assign(new Error(clash.message), { code: "CLIP_PICTURE_CONFLICT" });
    const original = beforeMap.authoredReferencePrompt ?? prompt;
    const authored = formal ? withoutGeneratedLegend(original, beforeMap.references) : original;
    const duplicate = new Set<string>();
    const indexSlots = (ids: string[]) => {
        const byId = new Map<string, number>();
        ids.forEach((id, i) => {
            if (byId.has(id)) duplicate.add(id);
            byId.set(id, i);
        });
        return byId;
    };
    indexSlots(before);
    const targets = indexSlots(after);
    const subjectByOld = new Map(beforeMap.subjectMap.map(row => [row.ordinal, row.id]));
    const subjectById = new Map(afterMap.subjectMap.map(row => [row.id, row.ordinal]));
    const reservedSubjects = new Set(afterMap.subjectMap.map(row => row.ordinal));
    const rebased = mapH3PromptOutsideDialogue(authored, part => part.replace(/<Picture\s+(\d+)>/giu, (tag, number: string) => {
        const index = Number(number) - 1, id = before[index];
        if (!id && !after[index]) return tag; // unrelated, already unresolved
        const destination = reminted.get(id) || id;
        const target = targets.get(destination);
        if (!id || target === undefined || duplicate.has(id) || duplicate.has(destination)) {
            throw Object.assign(new Error(`CLIP_PICTURE_CONFLICT: ${tag} 引用的图片无法唯一保留（${id || "原编号无绑定"}），请先修改正文中的该标签`),
                { code: "CLIP_PICTURE_CONFLICT", bindingId: id, picture: Number(number) });
        }
        return target === index ? tag : tag.replace(number, String(target + 1));
    }));
    const withLegend = (body: string) => authored === original ? body : ensurePictureTagsForBindings(body, afterMap.references);
    if (!changedSubjects || beforeMap.authoredReferencePrompt === undefined) return withLegend(rebased);
    const defined = new Set([...noDialogue(rebased).matchAll(/^[ \t]*<Subject\s+(\d+)>/gmiu)].map(match => Number(match[1])));
    return withLegend(mapH3PromptOutsideDialogue(rebased, part => part.replace(/<Subject\s+(\d+)>/giu, (tag, number: string) => {
        const n = Number(number), subject = subjectByOld.get(n), target = subject && subjectById.get(subject);
        if (!subject && !reservedSubjects.has(n)) return tag;
        if (!target || (target !== n && defined.has(target) && !subjectByOld.has(target))) {
            throw Object.assign(new Error(`CLIP_PICTURE_CONFLICT: ${tag} 对应的主体不能安全保留，请先核对原稿主体定义`), { code: "CLIP_PICTURE_CONFLICT" });
        }
        return target === n ? tag : `<Subject ${target}>`;
    })));
}

/** Apply the policy to a matching prompt/binding pair, never the stored compiler receipt. */
function projectReferencePolicy(project: Record<string, any>, segment: Record<string, any>, data: EpisodeProductionData,
    targetId: string, previous: Record<string, any> = segment) {
    const segments = data.director?.source.segments;
    const schedule = object(segment.productionClipProjection).shotOutfits;
    const scheduled = Array.isArray(schedule) && schedule.length > 0;
    // Preparing an unchanged legacy Clip may repair a shadowing display group. Only
    // authored reference policies, Shot look selections, and outstanding citations
    // change the prompt/reference relationship here. Explicit canvas edits are paired
    // at their own write boundary.
    if (!Array.isArray(segments) || !scheduled && !object(previous.productionClipProjection).referencePromptBaseline
        && !segments.some(item => String(object(item).id) === targetId && object(item).referenceOverrides)) return;
    const before = { ...previous };
    const source = data.director!.source;
    applySegmentReferenceOverrides(segment, segments, targetId, segment.h3CharacterGroups ?? before.h3CharacterGroups);
    applyClipLookSelection(segment, source, targetId);
    if (scheduled) {
        const owners = new Set(schedule.map((row: any) => String(row.subjectId)));
        const groups = object(segment.h3CharacterGroups);
        const scoped = Object.fromEntries(Object.entries(groups).filter(([, value]) => owners.has(object(value).subjectId)));
        if (Object.keys(scoped).length) segment.h3CharacterGroups = { ...groups,
            ...object(reconcileCharacterGroupOutfitSelection(scoped, segment.referenceBindings)) };
    }
    if (before.prompt && before.prompt === segment.prompt) {
        Object.assign(segment, referencePromptEditPatch(project, before, { ...before, ...segment }));
    }
}

/** Rebase Picture ordinals by binding identity after H3 references are reordered or extended. */
export function remapPromptPicturesByBinding(prompt: string, beforeValue: unknown, afterValue: unknown) {
    const before = enabledImageBindings(beforeValue), after = enabledImageBindings(afterValue);
    // A fresh compilation can add keyframes while the Clip still carries extra
    // manual references. Keep the compiler's Picture identities stable across
    // that larger effective list instead of skipping the rebase on count alone.
    const matches = before.map(binding => {
        const index = uniqueReferenceMatch(binding, after);
        return index === undefined ? undefined : index + 1;
    });
    if (matches.some(value => value === undefined) || new Set(matches).size !== before.length) return undefined;
    const ordinals = new Map(before.map((_, index) => [index + 1, matches[index]!]));
    let unresolved = false;
    const remapped = mapH3PromptOutsideDialogue(prompt, part => part.replace(/<Picture\s+(\d+)>/giu, (tag, number: string) => {
        const target = ordinals.get(Number(number));
        if (target === undefined) { unresolved = true; return tag; }
        return `<Picture ${target}>`;
    }));
    return unresolved ? undefined : remapped;
}

/**
 * `h3CharacterGroups` mixes authored selection with generated identity. An outfit
 * row's `id` is a hash of the source character node plus its image key, so
 * replacing or re-projecting that character node rewrites every outfit id with no
 * user edit at all; an absent `outfitEnabled` also means the same thing as `true`.
 * Comparing the raw rows would mark such a Clip as "manually edited" forever.
 */
function normalizeProjectedCharacterGroups(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([id, raw]) => {
        const group = object(raw), normalized: Record<string, unknown> = { ...group, outfitEnabled: group.outfitEnabled !== false };
        if (Array.isArray(group.outfits)) normalized.outfits = group.outfits.map(outfit => {
            const { id: _generatedOutfitId, ...rest } = object(outfit);
            return rest;
        });
        return [id, normalized];
    }));
}
/** Character-group outfits are a derived H3 view of the Subject bindings selected by this Clip. */
export function reconcileCharacterGroupOutfitSelection(groupsValue: unknown, bindingsValue: unknown) {
    if (!groupsValue || typeof groupsValue !== "object" || Array.isArray(groupsValue)) return groupsValue;
    const bindings = Array.isArray(bindingsValue) ? bindingsValue.map(object).filter(binding => binding.enabled !== false
        && String(binding.mediaType || "image") === "image") : [];
    return Object.fromEntries(Object.entries(groupsValue as Record<string, unknown>).map(([groupId, raw]) => {
        const group = object(raw);
        if (!Array.isArray(group.outfits)) return [groupId, group];
        const nodeId = String(group.characterNodeId || "");
        const outfits = group.outfits.map((rawOutfit) => {
            const outfit = object(rawOutfit), outfitId = String(outfit.id || "");
            const storageKey = String(outfit.storageKey || ""), url = String(outfit.url || "");
            const selected = bindings.some(binding => {
                const sameSlot = String(binding.groupId || "") === groupId && String(binding.outfitId || "") === outfitId;
                const sameSource = Boolean(nodeId && String(binding.sourceNodeId || "") === nodeId
                    && ((storageKey && String(binding.storageKey || "") === storageKey)
                        || (!storageKey && url && String(binding.url || "") === url)));
                const outfitBindingId = String(outfit.pictureBindingId || "");
                const selectedBindingId = String(binding.pictureBindingId || "");
                const groupSubjectId = String(group.subjectId || "");
                const bindingSubjectId = String(binding.subjectId || "");
                if (outfitBindingId && selectedBindingId && outfitBindingId !== selectedBindingId) return false;
                if (groupSubjectId && bindingSubjectId && groupSubjectId !== bindingSubjectId) return false;
                return sameSlot || sameSource;
            });
            return { ...outfit, enabled: selected };
        });
        return [groupId, { ...group, outfits, outfitEnabled: outfits.some(outfit => object(outfit).enabled === true) }];
    }));
}
/** Compare a projected field the way its authored meaning is defined, not its generated bytes. */
function comparableProjectionField(field: string, value: unknown) {
    return field === "referenceBindings" ? normalizeProjectedReferenceRoles(value)
        : field === "h3CharacterGroups" ? normalizeProjectedCharacterGroups(value) : value;
}
/**
 * 重拆镜后 syncClips 只 update/add 当前 Clip，旧投影段会留在画布 H3 节点成为孤儿。
 * 找出应从画布删掉的孤儿段 id：编译器投影段（有 targetId）、targetId 不在当前
 * 活跃时间线、无在跑任务；手动改过且未被当前 production 取代的段保留。
 * 只做判定，不发 op——调用方据此发 delete_h3_segment。
 */
export function orphanClipSegmentIds(
    segments: Array<Record<string, any>>,
    activeTargetIds: ReadonlySet<string>,
    currentShotIds: ReadonlySet<string> = new Set(),
): string[] {
    const orphans: string[] = [];
    for (const segment of segments) {
        const projection = object(segment.productionClipProjection);
        const targetId = String(projection.targetId || "");
        if (!targetId || activeTargetIds.has(targetId)) continue;
        const sourceShotIds = String(segment.sourceShotId || object(projection.nextValues).sourceShotId || "")
            .split("~").map(s => s.trim()).filter(Boolean);
        const supersededByCurrentProduction = sourceShotIds.some(shotId => currentShotIds.has(shotId));
        // 投影段的来源镜头已全部不在当前分镜里 = 整段被重拆取代，属孤儿。
        // 即便 prompts 阶段重写过 prompt/bindings 让 fieldHashes 失配（机器改动，非用户手改），
        // 也不能因此把它当「手动段」保护——否则重拆旧段永久存活并被 concat 进成片。
        // 只有「仍是当前镜头」或「根本没有投影的纯手动 H3 段」才受手动编辑保护。
        const storyboardGone = sourceShotIds.length > 0 && currentShotIds.size > 0 && !supersededByCurrentProduction;
        if (hasManualProjectionEdits(segment) && !supersededByCurrentProduction && !storyboardGone) continue;
        if (hasActiveH3SegmentTask(segment)) continue;
        const id = String(segment.id || "");
        if (id) orphans.push(id);
    }
    return orphans;
}

function hasManualProjectionEdits(segment: Record<string, any>) {
    const projection = object(segment.productionClipProjection), nextValues = object(projection.nextValues);
    if (Object.keys(nextValues).length) return CLIP_PROJECTION_FIELDS.some(field => {
        // 旧 projection 回执没有这几个新字段的基线；其缺失不能证明用户手工改过它们。
        // voiceReferenceNotes 由编译/运行时写入，运行后的值与编译基线不同属正常，不算人工改动。
        if (!Object.hasOwn(nextValues, field) && ["audioReferenceMode", "autoVoiceGroupIds", "voiceReferenceNotes", "voiceOverrides"].includes(field)) return false;
        return canonicalProduction(comparableProjectionField(field, segment[field]) ?? null) !== canonicalProduction(comparableProjectionField(field, nextValues[field]) ?? null);
    });
    const fieldHashes = object(projection.fieldHashes);
    return CLIP_PROJECTION_FIELDS.some(field => typeof fieldHashes[field] === "string" && clipFieldHash(segment[field]) !== fieldHashes[field]);
}
function clipFieldHash(value: unknown) { return crypto.createHash("sha256").update(canonicalProduction(value ?? null)).digest("hex"); }
function initialProjectionBaseline(existing: Record<string, any>, next: Record<string, any>) {
    const baseline: Record<string, string> = {};
    for (const key of CLIP_PROJECTION_FIELDS) {
        const value = existing[key];
        const empty = value === undefined || value === null || value === ""
            || Array.isArray(value) && value.length === 0
            || value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
        const blankPrompt = key === "prompt" && !hasExecutableH3Prompt(value);
        // A blank legacy Prompt/reference slot has no manual value to protect. Establish
        // that empty baseline once so the first successful compile can fill it in place.
        if (empty || blankPrompt || inputHash(value) === inputHash(next[key])) baseline[key] = inputHash(value);
    }
    return baseline;
}
export function clipInputHash(segment: Record<string, any>) {
    const fields: Array<[string, unknown]> = CLIP_PROJECTION_FIELDS.map(key => [key, segment[key] ?? null]);
    if (segment.productionClipProjection?.styleTemplateDeclared === true) fields.push(["styleTemplateDeclared", true]);
    if (segment.productionClipProjection?.shotOutfits?.length) fields.push(["shotOutfits", segment.productionClipProjection.shotOutfits]);
    return clipFieldHash(fields);
}

/** Rebase only H3 media fields that point at the changed shared entity source. */
export function sharedAssetClipInputOperations(project: Record<string, any>, source: { sourceProjectId: string; sourceNodeId: string },
    media: SharedSubjectPictureMedia[], protectedBindings: ReadonlySet<string> = new Set()): CanvasOperation[] {
    if (!media.length) return [];
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
    const nodeById = new Map(nodes.map(node => [String(node.id || ""), node]));
    const mediaByBindingId = new Map(media.map(item => [item.bindingId, item]));
    const isProtected = (item: Record<string,any>) => protectedBindings.has(String(item.pictureBindingId || ""))
        || item.resultSelectionPolicy?.mode === "selected_result";
    const linkedNode = (nodeId: string) => {
        const node = nodeById.get(nodeId), metadata = object(node?.metadata);
        const ref = object(metadata.sharedAssetReference || metadata.sharedAssetOrigin);
        return node && ref.sourceProjectId === source.sourceProjectId && ref.sourceNodeId === source.sourceNodeId ? node : undefined;
    };
    const roleMatches = (role: string, item: SharedSubjectPictureMedia) => {
        const aliases: Record<string, string[]> = { character_identity: ["identity", "appearance"], character_turnaround: ["identity", "turnaround", "clothing"], environment: ["environment", "scene"], scene: ["environment", "scene"], prop: ["prop", "identity"] };
        const values = aliases[role] || [role];
        return item.provides.some(value => values.includes(value)) || item.defaultFor.some(value => values.includes(value));
    };
    const characterImageFor = (reference: Record<string, any>, node: Record<string, any> | undefined): SharedClipImage | undefined => {
        if (!node || node.type !== "character") return undefined;
        const images = Array.isArray(node.metadata?.characterImages) ? node.metadata.characterImages as Array<Record<string, any>> : [];
        if (!images.length) return undefined;
        // The exact sourceNodeId has already established provenance. Within that node,
        // use the persisted H3 label to retain which shared look/outfit each slot means.
        const label = String(reference.label || "").split(/\s+[·•]\s+/).pop()?.trim() || "";
        const labels = (image: Record<string, any>) => [image.outfit, image.name, image.title].map(value => String(value || "").trim()).filter(Boolean);
        const matches = label ? images.filter(image => labels(image).some(value => label === value || label.endsWith(value))) : [];
        const picked = matches.length === 1 ? matches[0] : images.find(image => {
            const key = String(image.storageKey || image.url || image.content || "");
            return key && key === String(reference.storageKey || reference.url || "");
        });
        if (!picked) return undefined;
        return { ...picked, storageKey: String(picked.storageKey || ""), url: String(picked.url || picked.content || ""),
            mimeType: String(picked.mimeType || "image/png"), name: String(picked.outfit || picked.name || picked.title || node.title || "") };
    };
    const outfitImageBySlot = new Map<string, Map<string, SharedClipImage>>();
    for (const h3Node of nodes) {
        if (!String(h3Node.type || "").startsWith("minimax-h3:")) continue;
        const clipSegments = Array.isArray(h3Node.metadata?.segments) ? h3Node.metadata.segments as Array<Record<string, any>> : [];
        for (const segment of clipSegments) {
            for (const reference of Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : []) {
                const groupId = String(reference.groupId || ""), outfitId = String(reference.outfitId || ""), sourceNodeId = String(reference.sourceNodeId || "");
                if (!groupId || !outfitId || isProtected(reference) || !linkedNode(sourceNodeId)) continue;
                const image = characterImageFor(reference, linkedNode(sourceNodeId));
                if (!image?.storageKey) continue;
                const slot = `${sourceNodeId}\0${groupId}\0${outfitId}`;
                const candidates = outfitImageBySlot.get(slot) || new Map<string, SharedClipImage>();
                candidates.set(image.storageKey, image);
                outfitImageBySlot.set(slot, candidates);
            }
        }
    }
    const mediaFor = (reference: Record<string, any>, nodeId: string): SharedClipImage | undefined => {
        const direct = String(reference.pictureBindingId || "");
        if (direct && mediaByBindingId.has(direct)) {
            const matched = mediaByBindingId.get(direct);
            return matched?.nodeId === nodeId ? matched : undefined;
        }
        const nodeCandidates = media.filter(item => item.nodeId === nodeId);
        const subjectCandidates = reference.subjectId ? nodeCandidates.filter(item => item.subjectId === String(reference.subjectId)) : [];
        // Older Clip snapshots sometimes store the stable production entity ID in
        // subjectId instead of the Subject registry ID. The exact source node is
        // still authoritative, so only use it when it yields an unambiguous binding.
        let candidates = subjectCandidates.length ? subjectCandidates : nodeCandidates;
        const roleCandidates = candidates.filter(item => roleMatches(String(reference.role || ""), item));
        if (roleCandidates.length) candidates = roleCandidates;
        if (candidates.length === 1) return candidates[0];
        const defaults = candidates.filter(item => item.defaultFor.includes("identity"));
        return defaults.length === 1 ? defaults[0] : undefined;
    };
    const operations: CanvasOperation[] = [];
    for (const node of nodes) {
        if (!String(node.type || "").startsWith("minimax-h3:")) continue;
        const segments = Array.isArray(node.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [];
        for (const segment of segments) {
            const priorHash = clipInputHash(segment);
            const refs = Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : [];
            let changed = false;
            const referenceBindings: Array<Record<string, any>> = refs.map(reference => {
                const sourceNodeId = String(reference.sourceNodeId || "");
                const sourceNode = linkedNode(sourceNodeId);
                if (!sourceNode || isProtected(reference)) return reference;
                const selected = characterImageFor(reference, sourceNode) || mediaFor(reference, sourceNodeId);
                const next = selected
                    ? { ...reference, storageKey: selected.storageKey, url: selected.url || "", mimeType: selected.mimeType,
                        sourceNodeId, pictureBindingId: reference.pictureBindingId || selected.bindingId }
                    : { ...reference, storageKey: "", url: "", sourceNodeId };
                if (canonicalProduction(reference) !== canonicalProduction(next)) changed = true;
                return next;
            });
            const groups = object(segment.h3CharacterGroups);
            const h3CharacterGroups = Object.fromEntries(Object.entries(groups).map(([groupId, raw]) => {
                const group = object(raw), sourceNodeId = String(group.characterNodeId || ""), characterNode = linkedNode(sourceNodeId);
                if (!characterNode) return [groupId, raw];
                const metadata = object(characterNode.metadata);
                // The group's Clip-local selection is authoritative; snapshots follow media only.
                const outfits = (Array.isArray(group.outfits) ? group.outfits : []).map((rawOutfit: unknown) => {
                    const outfit = object(rawOutfit);
                    if (isProtected(outfit)) return rawOutfit;
                    const linkedReference = referenceBindings.find(reference => String(reference.groupId || "") === groupId
                        && String(reference.outfitId || "") === String(outfit.id || ""));
                    if (linkedReference && isProtected(linkedReference)) return rawOutfit;
                    const siblingImages = outfitImageBySlot.get(`${sourceNodeId}\0${groupId}\0${String(outfit.id || "")}`);
                    const siblingImage = siblingImages?.size === 1 ? [...siblingImages.values()][0] : undefined;
                    const selected = (linkedReference ? characterImageFor(linkedReference, characterNode) : undefined)
                        || siblingImage || characterImageFor(outfit, characterNode)
                        || mediaFor({ ...outfit, subjectId: group.subjectId, role: outfit.role }, sourceNodeId);
                    const next = selected
                        ? { ...outfit, url: selected.url || "", storageKey: selected.storageKey, mimeType: selected.mimeType, name: selected.name,
                            pictureBindingId: outfit.pictureBindingId || selected.bindingId }
                        : { ...outfit, url: "", storageKey: "" };
                    if (canonicalProduction(outfit) !== canonicalProduction(next)) changed = true;
                    return next;
                });
                const voice = metadata.characterVoiceUrl ? { url: metadata.characterVoiceUrl, name: metadata.characterVoiceName || "声线",
                    description: metadata.characterVoiceDescription || undefined, storageKey: metadata.characterVoiceStorageKey || undefined,
                    assetId: metadata.characterVoiceAssetId || undefined } : undefined;
                const nextGroup = { ...group, characterName: metadata.characterName || characterNode.title || group.characterName,
                    characterAssetId: metadata.characterAssetId || group.characterAssetId, outfits, voice };
                if (canonicalProduction(group) !== canonicalProduction(nextGroup)) changed = true;
                return [groupId, nextGroup];
            }));
            if (!changed) continue;
            // Use the same group-twin identity as the editor/compiler; distinct roles can share media.
            const deduped = dedupeReferenceSlotRows(referenceBindings as Array<Record<string, any>>);
            if (deduped.length !== referenceBindings.length) changed = true;
            const nextSegment: Record<string, any> = { ...segment, referenceBindings: deduped, h3CharacterGroups };
            const inputChanged = clipInputHash(nextSegment) !== priorHash;
            const projection = object(segment.productionClipProjection);
            const fieldHashes = { ...object(projection.fieldHashes),
                referenceBindings: clipFieldHash(deduped), h3CharacterGroups: clipFieldHash(h3CharacterGroups) };
            nextSegment.productionClipProjection = { ...projection,
                nextValues: { ...object(projection.nextValues), referenceBindings: deduped, h3CharacterGroups }, fieldHashes,
                inputHash: clipInputHash(nextSegment) };
            if (segment.resultStorageKey && inputChanged) nextSegment.inputOutdated = true;
            operations.push({ type: "update_h3_segment", nodeId: String(node.id), segmentId: String(segment.id), patch: nextSegment });
        }
    }
    return operations;
}
/** Refresh only redundant group snapshots, preserving the first position and each independent authored use. */
export function dedupeReferenceSlotRows(rows: Array<Record<string, any>>): Array<Record<string, any>> {
    const groups = rows.filter(row => row.groupId);
    const emitted = new Map<Record<string, any>, number>();
    const ordinary = new Set<string>();
    const result: Array<Record<string, any>> = [];
    for (const row of rows) {
        const twin = row.groupId ? row : findCharacterGroupTwin(row, groups);
        if (!twin) {
            // Two legacy aliases of the same ordinary source/use may be retired on refresh.
            // Never collapse distinct Shot anchors, fixed archives or explicit picture bindings.
            const key = referencePolicyMediaKey(row);
            if (key && row.assetId && row.sourceNodeId && !isClipStoryboardFrame(row) && !row.pictureBindingId && !row.mediaBinding) {
                const alias = canonicalProduction([key, row.assetId, row.sourceNodeId, row.role, row.enabled !== false,
                    row.resultSelectionPolicy, row.storyboardSubjectIds, row.tags, row.label, row.description]);
                if (ordinary.has(alias)) continue;
                ordinary.add(alias);
            }
            result.push(row);
            continue;
        }
        const index = emitted.get(twin) ?? result.length;
        const winner = result[index] ?? twin;
        result[index] = (row === twin) ? winner : { ...winner,
            ...(!winner.label && row.label ? { label: row.label } : {}),
            ...(!winner.pictureBindingId && row.pictureBindingId ? { pictureBindingId: row.pictureBindingId } : {}),
            ...(winner.order === undefined && row.order !== undefined ? { order: row.order } : {}),
        };
        emitted.set(twin, index);
    }
    return result;
}

function hasMissingPromptReferenceBindings(segment: Record<string, any>) {
    const bindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings.filter((binding: any) => binding?.enabled !== false) : [];
    const maximum: Record<string, number> = { Picture: 0, Video: 0, Audio: 0 };
    for (const match of String(segment.prompt || "").matchAll(/<(Picture|Video|Audio)\s+(\d+)>/g)) {
        maximum[match[1]] = Math.max(maximum[match[1]], Number(match[2]));
    }
    const count: Record<string, number> = {
        Picture: bindings.filter((binding: any) => String(binding.label || "").startsWith("<Picture ")).length,
        Video: bindings.filter((binding: any) => String(binding.label || "").startsWith("<Video ")).length,
        Audio: bindings.filter((binding: any) => String(binding.label || "").startsWith("<Audio ")).length,
    };
    return Object.entries(maximum).some(([kind, ordinal]) => ordinal > count[kind]);
}
function requiredSubjectStoryboardFrame(director: NonNullable<EpisodeProductionData["director"]>, shotId: string) {
    if (!isSubjectPromptAssembly(director.source)) return undefined;
    const shot = (Array.isArray(director.source.shots) ? director.source.shots : []).map(object).find(item => String(item.id || "") === shotId);
    return shotStoryboardKeyframe(Array.isArray(shot?.keyframes) ? shot.keyframes.map(object) : []);
}
function referenceMatchesSubjectFrame(director: NonNullable<EpisodeProductionData["director"]>, frame: Record<string, any>, reference: Record<string, any>) {
    const assetId = String(frame.assetId || frame.id || "");
    if (assetId && String(reference.assetId || "") === assetId) return true;
    const asset = director.assets[assetId];
    const nodeId = String(asset?.nodeId || frame.sourceNode?.nodeId || "");
    const referenceNodeId = String(reference.nodeId || reference.sourceNodeId || "");
    const storageKey = String(asset?.storageKey || "");
    const referenceStorageKey = String(reference.storageKey || "");
    // A Quick Storyboard frame is an archived clip reference, not an image node.
    // Match that direct media binding by storageKey instead of inventing an H3
    // node source that has no corresponding active image.
    if (storageKey && referenceStorageKey === storageKey) return true;
    if (!nodeId) return false;
    return Boolean(referenceNodeId === nodeId && (!storageKey || referenceStorageKey === storageKey));
}
/**
 * 同一张参考图只允许占一个 Picture 槽位。
 *
 * 历史投影里，环境（scene）绑定会同时从编译产物与兄弟片段继承各进一次，
 * 于是数组里出现两行完全相同的绑定：节点侧按顺序编号时会各占一个
 * <Picture N>，而编译产物只按真实条目编号，两边就此错开一位。
 * 结果是提示词里的 <Picture 2>（本应是角色）实际指向环境图，甚至越界报缺图。
 * 这里按“绑定 id（无 id 时退回 来源节点+资源键+角色）”去重，保留首次出现的顺序。
 */
function dedupeReferenceBindings<T>(bindings: T[]): T[] {
    const seen = new Set<string>();
    const unique: T[] = [];
    for (const value of bindings) {
        const reference = object(value);
        const id = String(reference.id || reference.bindingId || "");
        const key = id
            ? `id:${id}`
            : ["node", reference.sourceNodeId || reference.nodeId, reference.storageKey, reference.assetId, reference.role, reference.usage, reference.label]
                .map(item => String(item || "")).join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(value);
    }
    return unique;
}

/**
 * 继承兄弟段的场景图时按**媒体身份**去重，而不是按 binding id。
 * 同一个场景资产在每段编译后都有自己的 binding id，只用 id 去重会把同一张图重复继承几十次，
 * 既占满 H3 的 9 张图片上限，也让段卡出现一串重复的「图 N」。
 */
function dedupeInheritedSceneBindings(bindings: Array<Record<string, any>>): Array<Record<string, any>> {
    const seenMedia = new Set<string>();
    const seenIds = new Set<string>();
    const unique: Array<Record<string, any>> = [];
    for (const binding of bindings) {
        const id = String(binding.id || binding.bindingId || "");
        const media = String(binding.storageKey || binding.url || binding.assetId || binding.nodeId || id);
        if (!media || seenMedia.has(media) || (id && seenIds.has(id))) continue;
        if (id) seenIds.add(id);
        seenMedia.add(media);
        unique.push({ ...binding, order: unique.length });
    }
    return unique;
}

/** The normalized compiled slot order, not its raw image keys, pairs with
 * the freshly compiled Prompt. Preserve distinct manual slots and never assign
 * two rows the same compiled ordinal just because they share media bytes. */
function orderReferenceBindingsByArtifact<T>(bindings: T[], compiled: Array<Record<string, any>>): T[] {
    if (!compiled.length || !bindings.length) return bindings;
    const rows = bindings.map(object);
    const positions = new Map<number, number>();
    compiled.forEach((reference, rank) => {
        const index = uniqueReferenceMatch(reference, rows);
        if (index === undefined || positions.has(index)) return;
        positions.set(index, rank);
    });
    return bindings.map((value, index) => ({ value, index, rank: positions.get(index) ?? Number.MAX_SAFE_INTEGER }))
        .sort((left, right) => left.rank - right.rank || left.index - right.index)
        .map(item => item.value);
}

function formalSubjectIndexes(subjects: Array<Record<string, any>>) {
    const subjectsById = new Map(subjects.map(subject => [String(subject.id || ""), subject]));
    const subjectIdsBySourceNode = new Map<string, Set<string>>();
    for (const subject of subjects) for (const binding of (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).map(object)) {
        const subjectId = String(subject.id || ""), sourceIds = [String(object(binding.sourceNode).nodeId || "").trim(), String(object(subject.entityRef).id || "").trim()];
        if (!subjectId) continue;
        for (const sourceId of new Set(sourceIds.filter(Boolean))) {
            const ids = subjectIdsBySourceNode.get(sourceId) || new Set<string>();
            ids.add(subjectId);
            subjectIdsBySourceNode.set(sourceId, ids);
        }
    }
    return { subjectsById, subjectIdsBySourceNode };
}
function formalSubjectIdForCharacterGroup(value: unknown, subjectsById: Map<string, Record<string, any>>, subjectIdsBySourceNode: Map<string, Set<string>>) {
    const characterGroup = object(value), subjectId = String(characterGroup.subjectId || "").trim();
    if (subjectsById.has(subjectId)) return subjectId;
    const nodeId = String(characterGroup.characterNodeId || "").trim();
    const candidates = subjectIdsBySourceNode.get(nodeId);
    if (candidates?.size === 1) return [...candidates][0];
    // Borrowing a node adds a second consumer; its unique registered entity
    // owner still identifies old groups whose subjectId was the node ID.
    const owners = [...(candidates || [])].filter(id => String(object(subjectsById.get(id)?.entityRef).id || "") === nodeId);
    return owners.length === 1 ? owners[0] : "";
}
/** Project only registry-backed groups. Manual outfits need no snapshot to remain enabled. */
export function reconcileFormalCharacterGroupSelections(groupsValue: unknown, bindings: unknown, subjectsValue: unknown): Record<string, any> {
    const groups = object(groupsValue);
    const { subjectsById, subjectIdsBySourceNode } = formalSubjectIndexes(Array.isArray(subjectsValue) ? subjectsValue.map(object) : []);
    const ownerOf = (group: unknown) => formalSubjectIdForCharacterGroup(group, subjectsById, subjectIdsBySourceNode);
    const normalizedBindings = (Array.isArray(bindings) ? bindings : []).map(object).map(binding => {
        if (!binding.subjectId || subjectsById.has(String(binding.subjectId))) return binding;
        const subjectId = ownerOf({ subjectId: binding.subjectId, characterNodeId: binding.sourceNodeId });
        return subjectId ? { ...binding, subjectId } : binding;
    });
    const formal = Object.fromEntries(Object.entries(groups).flatMap(([id, value]) => {
        const subjectId = ownerOf(value);
        return subjectId ? [[id, { ...object(value), subjectId }]] : [];
    }));
    return Object.keys(formal).length ? { ...groups, ...object(reconcileCharacterGroupOutfitSelection(formal, normalizedBindings)) } : groups;
}
function pictureBindingSelectsMedia(picture: Record<string, any>, key: string) {
    if (!key) return false;
    const selection = object(picture.selection);
    const resultId = String(selection.resultId || "");
    return [String(picture.storageKey || ""), String(selection.storageKey || ""), resultId.split(":character-image:").at(-1)].includes(key);
}

/**
 * Project a Shot's explicit look choice onto this Clip only. A saved loose
 * snapshot and a character-group slot are two representations of the same
 * selection, not two inputs. Never select or deduplicate by media alone.
 */
function applyClipLookSelection(segment: Record<string, any>, source: Record<string, any>, targetId: string) {
    const sourceSegment = (Array.isArray(source.segments) ? source.segments : []).map(object)
        .find(row => String(row.id || "") === targetId);
    const policy = object(sourceSegment?.referenceOverrides);
    const overrides = policy.lookOverrides;
    if (!Array.isArray(overrides) || !overrides.length) return;
    const exclusions = new Set((Array.isArray(policy.excluded) ? policy.excluded : []).map(value => String(object(value).storageKey || "")));
    const disabledIds = new Set(policy.mode === "manual" && Array.isArray(policy.disabled) ? policy.disabled.map(String) : []);
    const subjects = (Array.isArray(source.subject_registry) ? source.subject_registry : []).map(object);
    const { subjectsById, subjectIdsBySourceNode } = formalSubjectIndexes(subjects);
    let bindings = (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).map(object);
    const groups = { ...object(segment.h3CharacterGroups) };
    const { owners: shotOwners } = shotOutfits(source, Array.isArray(sourceSegment?.shot_ids) ? sourceSegment.shot_ids.map(String) : []);
    let changed = false, groupsChanged = false;
    const order = Array.isArray(segment.referenceOrder) ? segment.referenceOrder.map(String) : [];
    const aliases = new Map<string, string>();
    for (const raw of overrides) {
        const entry = object(raw), from = String(entry.fromStorageKey || ""), to = String(entry.toStorageKey || "");
        const subjectId = String(entry.subjectId || ""), subject = subjectsById.get(subjectId);
        if (!subject || shotOwners.has(subjectId) || !from || !to || from === to) continue;
        const pictures = (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).map(object);
        const pictureIds = new Set(pictures.map(picture => String(picture.id || "")).filter(Boolean));
        const newPictures = pictures.filter(picture => pictureBindingSelectsMedia(picture, to));
        const picture = newPictures.length === 1 ? newPictures[0] : undefined;
        const pictureBindingId = String(picture?.id || "");
        const purpose = Array.isArray(picture?.provides) ? picture.provides.map(String) : undefined;
        const scopedGroups = Object.entries(groups).filter(([, group]) =>
            formalSubjectIdForCharacterGroup(group, subjectsById, subjectIdsBySourceNode) === subjectId);
        const groupIds = new Set(scopedGroups.map(([id]) => id));
        const matches = (binding: Record<string, any>) => {
            if (String(binding.mediaType || "image") !== "image"
                || ["storyboard", "keyframe", "scene", "environment", "prop", "continuity_anchor"].includes(String(binding.role || ""))) return false;
            const key = String(binding.storageKey || "");
            if (key !== from && key !== to) return false;
            const explicitSubject = String(binding.subjectId || "");
            if (explicitSubject && subjectsById.has(explicitSubject) && explicitSubject !== subjectId) return false;
            if (explicitSubject === subjectId || pictureIds.has(String(binding.pictureBindingId || ""))
                || groupIds.has(String(binding.groupId || ""))) return true;
            const nodeSubjects = subjectIdsBySourceNode.get(String(binding.sourceNodeId || ""));
            if (nodeSubjects?.size === 1 && nodeSubjects.has(subjectId)) return true;
            // A single old untyped character binding imported without identity
            // can be upgraded; never match an explicitly different subject.
            return key === from && !explicitSubject && !binding.sourceNodeId && !binding.groupId && !binding.pictureBindingId
                && ["character", "character_identity", "character_turnaround"].includes(String(binding.role || ""))
                && bindings.filter(ref => ref.storageKey === from).length === 1;
        };
        const matched = bindings.filter(matches);
        const previous = matched.find(ref => ref.storageKey === from) ?? matched[0];
        const slots = scopedGroups.flatMap(([id, value]) => {
            const group = object(value);
            return (Array.isArray(group.outfits) ? group.outfits : []).map(object)
                .filter(outfit => outfit.id && String(outfit.storageKey || "") === to).map(outfit => ({ id, group, outfit }));
        });
        const linkedSlots = slots.filter(slot => previous?.groupId === slot.id);
        const slot = linkedSlots.length === 1 ? linkedSlots[0] : slots.length === 1 ? slots[0] : undefined;
        if (!previous && !slot) continue;
        const enabled = !exclusions.has(to) && (!previous || previous.enabled !== false && !disabledIds.has(String(previous.id || "")));
        for (const [id, value] of scopedGroups) {
            const group = object(value);
            if (!Array.isArray(group.outfits)) continue;
            const outfits = group.outfits.map((rawOutfit: unknown) => {
                const outfit = object(rawOutfit);
                if (id === slot?.id && outfit.id === slot.outfit.id) return {
                    ...outfit, enabled, ...(pictureBindingId ? { pictureBindingId } : {}),
                    ...(purpose?.length ? { picturePurpose: purpose } : {}),
                };
                return outfit.storageKey === from || (slot && outfit.storageKey === to) ? { ...outfit, enabled: false } : outfit;
            });
            groups[id] = { ...group, outfits, outfitEnabled: outfits.some(outfit => outfit.enabled !== false) };
            groupsChanged = true;
        }
        if (!previous) continue;
        const { groupId: _oldGroup, outfitId: _oldOutfit, url: _oldUrl, pictureBindingId: _oldPicture, picturePurpose: _oldPurpose, ...metadata } = previous;
        const next: Record<string, any> = {
            ...metadata, storageKey: to, subjectId, enabled,
            ...(pictureBindingId ? { pictureBindingId } : {}),
            ...(purpose?.length ? { picturePurpose: purpose, tags: [...new Set([...(Array.isArray(metadata.tags) ? metadata.tags : []), ...purpose])] } : {}),
            ...(slot ? { groupId: slot.id, outfitId: slot.outfit.id, sourceNodeId: slot.group.characterNodeId,
                role: slot.outfit.role || "character_turnaround" } : {}),
        };
        const matchedSet = new Set(matched);
        bindings = bindings.flatMap(ref => ref === previous && !exclusions.has(to) ? [next] : matchedSet.has(ref) ? [] : [ref]);
        for (const ref of matched) if (ref.id && ref.id !== next.id && next.id) aliases.set(String(ref.id), String(next.id));
        changed = true;
    }
    if (groupsChanged) segment.h3CharacterGroups = groups;
    if (changed) {
        segment.referenceBindings = bindings;
        const ids = bindings.map(binding => String(binding.id || "")).filter(Boolean);
        segment.referenceOrder = clipReferenceOrder(order.map(id => aliases.get(id) || id), ids, groups);
    }
}

function reconcileSubjectImageReferences(segment: Record<string, any>, director: NonNullable<EpisodeProductionData["director"]>,
    group: EpisodeProductionData["clipGroups"][number], compiledBindings?: unknown, legacyArtifactBindings: readonly Record<string, any>[] = []) {
    if (!isSubjectPromptAssembly(director.source)) return;
    const subjects = (Array.isArray(director.source.subject_registry) ? director.source.subject_registry : []).map(object);
    const { subjectsById, subjectIdsBySourceNode } = formalSubjectIndexes(subjects);
    const bindingsById = new Map<string, { subjectId: string; binding: Record<string, any> }>();
    const bindingsByNodeId = new Map<string, { subjectId: string; binding: Record<string, any> }[]>();
    const bindingsByAssetId = new Map<string, { subjectId: string; binding: Record<string, any> }[]>();
    for (const subject of subjects) for (const binding of (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).map(object)) {
        const subjectId = String(subject.id || ""), bindingId = String(binding.id || "");
        if (bindingId) bindingsById.set(bindingId, { subjectId, binding });
        const nodeId = String(object(binding.sourceNode).nodeId || "");
        if (nodeId) bindingsByNodeId.set(nodeId, [...(bindingsByNodeId.get(nodeId) || []), { subjectId, binding }]);
        const assetId = String(binding.assetId || "");
        if (assetId && bindingId) bindingsByAssetId.set(assetId, [...(bindingsByAssetId.get(assetId) || []), { subjectId, binding }]);
    }
    const sourceShots = new Map((Array.isArray(director.source.shots) ? director.source.shots : []).map(object).map(shot => [String(shot.id || ""), shot]));
    const clipShots = group.shotIds.map(id => sourceShots.get(id));
    // Older artifacts can explicitly carry an approved standalone picture while
    // their Shots lack Subject-picture metadata. An omitted field isn't an
    // explicit empty list. Keep only the exact original artifact binding, not
    // any legacy group snapshot, another outfit, or a same-name replacement.
    const bindingProof = (row: Record<string, any>) => row.id && row.sourceNodeId && row.storageKey
        ? JSON.stringify([row.id, row.sourceNodeId, row.storageKey, row.pictureBindingId || ""]) : "";
    const legacyPictures = clipShots.length && clipShots.every(shot => shot && !Array.isArray(shot.subject_usages))
        ? new Set(legacyArtifactBindings.filter(row => row.enabled !== false && !row.groupId && row.mediaType === "image").map(bindingProof).filter(Boolean))
        : new Set<string>();
    const usedBindingIds = new Set<string>();
    const visuallyUsedSubjectIds = new Set<string>();
    for (const shot of clipShots) {
        for (const usage of (Array.isArray(shot?.subject_usages) ? shot.subject_usages : []).map(object)) {
            const subjectId = String(usage.subjectId || ""), subject = subjectsById.get(subjectId);
            if (!subject) continue;
            const resolved = resolveSubjectPictureBindingIds(subject, usage);
            for (const bindingId of resolved.bindingIds) usedBindingIds.add(bindingId);
            if (usage.presentation === "visible" && resolved.bindingIds.length) visuallyUsedSubjectIds.add(subjectId);
        }
    }
    const sourceSegment = (Array.isArray(director.source.segments) ? director.source.segments : []).map(object)
        .find(segment => String(segment.id || "") === String(group.id));
    const additions = object(sourceSegment?.referenceOverrides).additions;
    const manualIds = new Set((Array.isArray(additions) ? additions : []).map(row => String(object(row).id || "")).filter(Boolean));
    const referenceIsUsed = (reference: Record<string, any>): boolean | undefined => {
        if (manualIds.has(String(reference.id || "")) || (!reference.groupId && legacyPictures.has(bindingProof(reference)))) return true;
        const explicitSubjectId = String(reference.subjectId || "");
        const nodeId = String(reference.sourceNodeId || reference.nodeId || "");
        const nodeBindings = bindingsByNodeId.get(nodeId) || [];
        const knownSubjectId = explicitSubjectId && subjectsById.has(explicitSubjectId) ? explicitSubjectId : "";
        // Legacy character-group references may carry the stable production entity
        // node ID as subjectId. Resolve those only through the exact source node and
        // then the Shot's explicitly selected pictureBindingIds; never by display name.
        if (explicitSubjectId && !knownSubjectId && !nodeBindings.length) return false;
        const bindingId = String(reference.pictureBindingId || reference.outfitId || "");
        const byId = bindingsById.get(bindingId);
        if (byId) return usedBindingIds.has(bindingId);
        const subjectId = knownSubjectId
            ? knownSubjectId
            : new Set(nodeBindings.map(item => item.subjectId)).size === 1 ? nodeBindings[0]?.subjectId || "" : "";
        if (!subjectId) {
            // A legacy character snapshot may have only the asset-plan ID.
            // Don't infer from media, unrelated manual roles, or an ambiguous asset.
            if (!explicitSubjectId && !nodeId && !bindingId && !reference.groupId
                && ["character", "character_identity", "character_turnaround"].includes(String(reference.role || ""))) {
                const candidates = bindingsByAssetId.get(String(reference.assetId || "")) || [];
                if (candidates.length === 1) {
                    const id = String(candidates[0].binding.id);
                    // If a formal row already occupies this logical slot, don't keep its legacy twin.
                    if (usedBindingIds.has(id) && references.some(other => other !== reference && other.enabled !== false
                        && other.subjectId === candidates[0].subjectId && other.pictureBindingId === id)) return false;
                    return usedBindingIds.has(id);
                }
            }
            return undefined;
        }
        const pictureBindingIds = nodeBindings.filter(item => item.subjectId === subjectId).map(item => String(item.binding.id || ""));
        return pictureBindingIds.length ? pictureBindingIds.some(id => usedBindingIds.has(id)) : visuallyUsedSubjectIds.has(subjectId);
    };
    const references = Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : [];
    segment.referenceBindings = references.filter(reference => {
        if (reference.enabled === false || reference.mediaType !== "image" || ["storyboard", "keyframe"].includes(String(reference.role || ""))) return true;
        // A bound picture is retained only when a Shot explicitly selects it for this Clip.
        // Keyframe subjectIds and camera attention do not participate in this decision.
        const used = referenceIsUsed(reference);
        return used === undefined || used;
    });
    if (!segment.h3CharacterGroups) return;
    const groups = reconcileFormalCharacterGroupSelections(segment.h3CharacterGroups, compiledBindings ?? segment.referenceBindings, subjects);
    segment.h3CharacterGroups = groups;
    for (const [id, value] of Object.entries(groups)) {
        const characterGroup = object(value);
        const subjectId = formalSubjectIdForCharacterGroup(characterGroup, subjectsById, subjectIdsBySourceNode);
        if (!subjectId) continue;
        const normalized = String(characterGroup.subjectId || "") === subjectId ? characterGroup : { ...characterGroup, subjectId };
        groups[id] = !visuallyUsedSubjectIds.has(subjectId) && normalized.outfitEnabled !== false
            ? { ...normalized, outfitEnabled: false }
            : normalized;
    }
}
/**
 * 造型章节范围 → 本段实际使用的角色图（影策 DefaultLook 等价）。
 * 只认编译产物里该角色唯一的一条身份图引用；章列表由调用方从 chapter_ids_json 真值派生。
 * 返回 nodeId → 替换用的媒体；没有命中或无章列表时返回空表，调用方保持编译产物原样。
 */
export function resolveChapterLookMedia(
    references: readonly Record<string, any>[],
    nodes: readonly Record<string, any>[],
    episodeChapters: readonly number[],
): Map<string, { storageKey: string; url: string }> {
    const overrides = new Map<string, { storageKey: string; url: string }>();
    if (!episodeChapters.length) return overrides;
    const pictureRefs = references.filter((ref) => String(ref.label || "").startsWith("<Picture"));
    for (const ref of pictureRefs) {
        const nodeId = String(ref.nodeId || "");
        if (!nodeId || overrides.has(nodeId)) continue;
        if (pictureRefs.filter((item) => String(item.nodeId || "") === nodeId).length !== 1) continue;
        const characterNode = nodes.find((node) => node.id === nodeId && node.type === "character");
        if (!characterNode) continue;
        const metadata = object(characterNode.metadata);
        const images = (Array.isArray(metadata.characterImages) ? metadata.characterImages : []).map(object);
        if (images.length < 2) continue;
        const index = matchChapterLookIndex(images, episodeChapters);
        if (index < 0) continue;
        const picked = images[index]!;
        const storageKey = String(picked.storageKey || "");
        if (!storageKey || storageKey === String(ref.storageKey || "")) continue;
        overrides.set(nodeId, { storageKey, url: String(picked.url || picked.dataUrl || "") });
    }
    return overrides;
}

export function buildProductionClip(project: Record<string, any>, published: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], segmentId: string, runSettings?: Record<string, unknown>, h3Defaults?: Record<string, unknown>, maxAudiosResolver: MaxAudiosResolver = defaultMaxAudiosResolver, episodeChapters: readonly number[] = [], voiceOverrides: unknown = {}) {
    const nodes: Record<string, any>[] = Array.isArray(project.nodes) ? project.nodes : [];
    const shots = group.shotIds.map(id => published.shots.find(shot => shot.id === id)).filter((shot): shot is NonNullable<typeof shot> => !!shot);
    const settings = runSettings || published.settings as unknown as Record<string, unknown>;
    // [临时] 注释掉 H3 模型设置强制覆盖，模型回落到节点 metadata（本地 ComfyUI 模型）
    // const h3Model = String(object(settings.h3Models)[group.id] || settings.h3Model || "");
    const authored = directorArtifact(published, "h3", group.id);
    const d = published.director!;
    if (!currentCompilationArtifact(d, authored) || authored.receipt.promptHash !== authored.sha256) throw new Error("编译回执已过期，请修改源稿后重新编译");
    const planned = (d.source.segments as Array<Record<string, any>>).find(s => s.id === group.id)!;
    const timing = sourceClipTiming(d.source, group);
    if (!timing) throw new Error("Clip 镜头或帧率不完整，无法编译");
    const styleTemplateId = planned.styleTemplateId ?? null;
    if (styleTemplateId !== null && !(isH3StyleTemplateId(styleTemplateId) || typeof styleTemplateId === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(styleTemplateId))) throw new Error(`无效 H3 风格模板 ID：${styleTemplateId}`);
    const subjectIdsByAsset = new Map<string, Set<string>>();
    for (const subject of Array.isArray(d.source.subject_registry) ? d.source.subject_registry as Array<Record<string, any>> : []) {
        for (const binding of Array.isArray(subject.pictureBindings) ? subject.pictureBindings as Array<Record<string, any>> : []) {
            const assetId = String(binding.assetId || "");
            if (!assetId) continue;
            const ids = subjectIdsByAsset.get(assetId) || new Set<string>();
            ids.add(String(subject.id)); subjectIdsByAsset.set(assetId, ids);
        }
    }
    const pictureBindingFor = (ref: Record<string, any>, subjectId: string | undefined) => {
        if (!subjectId) return undefined;
        const subject = (Array.isArray(d.source.subject_registry) ? d.source.subject_registry : [])
            .map(object).find(item => String(item.id || "") === subjectId);
        const pictures = (Array.isArray(subject?.pictureBindings) ? subject.pictureBindings : []).map(object);
        const exact = ref.pictureBindingId && pictures.find(binding => binding.id === ref.pictureBindingId);
        if (exact) return exact;
        const matches = pictures.filter(binding => String(object(binding.sourceNode).nodeId || "") === String(ref.nodeId || "")
                && String(binding.assetId || "") === String(ref.assetId || ""));
        const explicit = matches.filter(binding => object(binding.selection).mode === "selected_result"
            && pictureBindingSelectsMedia(binding, String(ref.storageKey || "")));
        return explicit.length === 1 ? explicit[0] : matches.length === 1 ? matches[0] : undefined;
    };
    // 造型章节范围（影策 DefaultLook 等价）：章序号真值来自 drama_episodes.chapter_ids_json
    // → source_chapters.chapter_index，经编译输入传入。老剧目没有章列表时为空，选图保持
    // 编译产物/角色主图原样，绝不臆造章节。只在本段该角色恰好一条身份图引用时替换，
    // 避免把多张参考图压成同一张；替换只发生在投影层，不改正式稿/编译回执。
    const chapterLookMedia = resolveChapterLookMedia(authored.references as Array<Record<string, any>>, nodes, episodeChapters);
    const chapterRef = (ref: Record<string, any>): Record<string, any> => {
        const override = chapterLookMedia.get(String(ref.nodeId || ""));
        return override && String(ref.label || "").startsWith("<Picture")
            ? { ...ref, storageKey: override.storageKey, ...(override.url ? { url: override.url } : {}) }
            : ref;
    };
    // Both the snapshot and its group consume the same chapter / explicit look
    // selection. Resolving the chapter again for the group can revive the old look.
    const selectedReferences = authored.references.map(rawRef => {
        const rawSubjectIds = subjectIdsByAsset.get(String(rawRef.assetId || ""));
        const subjectId = rawRef.role === "keyframe" || rawRef.role === "storyboard" ? undefined
            : String(rawRef.subjectId || "") || (rawSubjectIds?.size === 1 ? [...rawSubjectIds][0] : undefined);
        const binding = pictureBindingFor(rawRef, subjectId);
        const purposes = pictureBindingPurposes(binding);
        const ref = binding?.selection?.mode === "selected_result" || purposes.length
            ? rawRef : chapterRef(rawRef);
        const selected: Record<string, any> & typeof rawRef = { ...rawRef, ...ref, ...(subjectId ? { subjectId } : {}) };
        return { ref: selected, subjectId, pictureBinding: binding };
    });
    const bindings: Array<Record<string, unknown>> = selectedReferences.map(({ ref, subjectId, pictureBinding }, index) => {
        const pictureBindingId = String(pictureBinding?.id || "") || undefined;
        const picturePurpose = pictureBindingPurposes(pictureBinding);
        const bindingId = String(ref.bindingId || stableId("binding", group.id, ref.label));
        // 参考图显示名：绑定过去只存 <Picture N>，前端只能显示「参考图 N」。
        // 名称真值优先取主体（角色）名，其次取源节点标题；都取不到就不写该字段，不编名字。
        const subjectRecord = subjectId
            ? (Array.isArray(d.source.subject_registry) ? d.source.subject_registry as Array<Record<string, any>> : [])
                .map(object).find(item => String(item.id || "") === String(subjectId))
            : undefined;
        const entityId = String(subjectRecord?.entityRef?.id || "");
        const subjectAsset = (Array.isArray(d.source.asset_plan) ? d.source.asset_plan : []).map(object)
            .find(row => String(row.entity_id || "") === entityId || String(row.id || "") === entityId);
        const ownerName = String(subjectRecord?.name || subjectAsset?.asset_name || subjectAsset?.name || "");
        const displayName = pictureBinding && ownerName
            ? nameForPicturePurposes(ownerName, picturePurpose, String(subjectRecord?.kind || ""))
            : String(ref.name || ownerName || nodes.find(node => String(node.id) === String(ref.nodeId || ""))?.title || "");
        const assetId = !ref.nodeId && ref.bindingId
            ? String(ref.bindingId)
            : stableId("asset", String(ref.nodeId || ref.assetId || ref.bindingId || ""), ref.storageKey);
        return {
            id: bindingId, assetId,
            label: ref.label, role: picturePurpose.length ? roleForPicturePurposes(String(subjectRecord?.kind || ""), picturePurpose) : ref.role === "environment" ? "scene" : ref.role, tags: [], enabled: true, usage: "reference",
            mediaType: ref.label.startsWith("<Video") ? "video" : ref.label.startsWith("<Audio") ? "audio" : "image",
            storageKey: ref.storageKey, ...(ref.nodeId ? { sourceNodeId: ref.nodeId } : {}), order: index,
            ...(displayName ? { name: displayName } : {}),
            ...(ref.subjectId || subjectId ? { subjectId: ref.subjectId || subjectId } : {}),
            ...(pictureBindingId ? { pictureBindingId } : {}),
            ...(picturePurpose?.length ? { picturePurpose } : {}),
        };
    });
    let characterGroups: Record<string, unknown> = {};
    const selectedRows = selectedReferences.map(({ ref }) => ref);
    for (const characterNodeId of new Set(selectedRows.filter(ref => nodes.some(n => n.id === ref.nodeId && n.type === "character")).map(ref => ref.nodeId))) {
        const refs = selectedRows.filter(ref => ref.nodeId === characterNodeId);
        // A borrowed attribute must not create a character group named after
        // its donor or automatically adopt the donor's voice/catalog.
        const borrowed = selectedReferences.some(({ ref, subjectId, pictureBinding }) => {
            if (ref.nodeId !== characterNodeId || !subjectId || !pictureBinding) return false;
            const subject = (Array.isArray(d.source.subject_registry) ? d.source.subject_registry : []).map(object).find(row => row.id === subjectId);
            const ownAsset = (Array.isArray(d.source.asset_plan) ? d.source.asset_plan : []).map(object)
                .find(row => row.entity_id === subject?.entityRef?.id || row.id === subject?.entityRef?.id);
            return ownAsset?.id && ownAsset.id !== pictureBinding.assetId;
        });
        if (borrowed) continue;
        // A source node may lend its image to another formal Subject. An H3
        // group can carry only one Subject; keep exact snapshots if ownership is mixed.
        if (new Set(refs.map(ref => ref.subjectId).filter(Boolean)).size > 1) continue;
        const characterNode = nodes.find(n => n.id === characterNodeId)!;
        // Some formal Subject bindings reference an archived image directly. A
        // projected `character` node can exist without a characterImages outfit
        // catalog; keep that verified binding instead of blocking Clip sync or
        // manufacturing a second catalog entry for the same image.
        if (!Array.isArray(object(characterNode.metadata).characterImages) || !object(characterNode.metadata).characterImages.length) continue;
        const built = buildCharacterGroupFromExistingNode(characterNode, {
            selectedOutfitStorageKeys: refs.filter(r => r.label.startsWith("<Picture")).map(r => r.storageKey),
            voiceEnabled: refs.some(r => r.label.startsWith("<Audio")), subjectId: String(refs.find(r => r.subjectId)?.subjectId || characterNodeId),
        });
        const pictureRefs = refs.filter(ref => ref.label.startsWith("<Picture"));
        const mappedPictureRefs = pictureRefs.map(ref => built.refs.find(candidate => candidate.storageKey === ref.storageKey && candidate.sourceNodeId === ref.nodeId));
        // Character groups have one slot per source image. If multiple authored
        // Picture labels resolve to the same slot, resolveCharacterGroupBindings
        // would collapse them and leave a prompt label without a Clip reference.
        // Keep the exact compiler bindings in that case; the group is optional UI
        // metadata and must not change the compiled image count.
        if (mappedPictureRefs.some(ref => !ref) || new Set(mappedPictureRefs.map(ref => ref!.id)).size !== pictureRefs.length) continue;
        const groupOutfits = built.group.outfits.map(outfit => {
            const projectedReference = bindings.find(ref => ref.sourceNodeId === characterNodeId && ref.storageKey === outfit.storageKey);
            const pictureBindingId = String(projectedReference?.pictureBindingId || "") || undefined;
            const picturePurpose = Array.isArray(projectedReference?.picturePurpose) ? projectedReference.picturePurpose.map(String) : undefined;
            return pictureBindingId || picturePurpose?.length ? { ...outfit, ...(pictureBindingId ? { pictureBindingId } : {}), ...(picturePurpose?.length ? { picturePurpose } : {}) } : outfit;
        });
        characterGroups[built.group.id] = { ...built.group, outfits: groupOutfits };
        bindings.forEach((binding, index) => {
            const groupRef = built.refs.find(ref => ref.storageKey === binding.storageKey && ref.sourceNodeId === binding.sourceNodeId);
            if (groupRef) bindings[index] = { ...groupRef, order: index,
                ...(binding.name ? { name: binding.name } : {}),
                ...(Array.isArray(binding.picturePurpose) && binding.picturePurpose.length ? { role: binding.role } : {}),
                ...(binding.pictureBindingId ? { pictureBindingId: binding.pictureBindingId } : {}),
                ...(Array.isArray(binding.picturePurpose) ? { picturePurpose: binding.picturePurpose } : {}),
                ...(Array.isArray(binding.picturePurpose) ? { tags: [...new Set([...groupRef.tags, ...binding.picturePurpose.map(String)])] } : {}) };
        });
    }
    // 段级音色覆写（用户真值，来自已绑定 Clip 的 segment.voiceOverrides）：套到角色组本体 voice 上后再
    // 派生 autoVoiceGroupIds，使「手指派了声音但本体没声线」的角色也能按开口顺序进入参考清单；
    // 没有覆写的组沿用本体 voice = 自动音色。清掉覆写即恢复自动，不改开口集合。
    const normalizedVoiceOverrides = normalizeVoiceOverrides(voiceOverrides);
    characterGroups = applyVoiceOverridesToGroups(characterGroups, normalizedVoiceOverrides);
    // 「按对白自动音色」：与影策 dramaSegmentVoicedSpeakers 等价地从上稿台词推导本段开口角色，
    // 把结果落到 autoVoiceGroupIds，并在 auto 模式下直接改写各组 voiceEnabled，让下游
    // reference-contract.resolveCharacterGroupBindings 照常派生出 audio 引用。custom 模式下
    // 逐组开关由用户持有，productionClipProjection 会从既有 Clip 恢复，不被编译冲掉。
    const taskMode = ({ T2VA: "t2v", I2VA: "i2v", FL2VA: "fl2v", L2VA: "l2v", Ref2VA: "ref2va" } as Record<string, string>)[String(planned.mode)];
    if (!taskMode) throw new Error(`未知 Acheng 模式 ${planned.mode}`);
    // 影策 profile.MaxAudios 的本地读取：节点 selectedVideoModel → 制作设置 → H3 默认值，
    // 再按本段模式收窄（非 ref2va = 0）。auto 派生列表必须与运行时 h3-runner 用同一上限。
    const clipNodeMetadata = object(nodes.find((node: any) => node.id === group.nodeId)?.metadata);
    const clipVideoModel = String(clipNodeMetadata.selectedVideoModel || object(settings).selectedVideoModel || object(h3Defaults).selectedVideoModel || "").trim();
    const autoVoiceMaxAudios = effectiveAudioLimit(maxAudiosResolver, clipVideoModel, taskMode);
    const autoVoiceGroupIds = deriveAutoVoiceGroupIds({ source: d.source, shotIds: group.shotIds, groups: characterGroups, maxAudios: autoVoiceMaxAudios });
    // 影策式段级 Note：给所有开口但未随请求发送的角色写明原因（无样本/模式不支持/超限），
    // 与 autoVoiceGroupIds 共用同一上限与开口顺序，落进 metadata.segments[].voiceReferenceNotes。
    const voiceCandidates = deriveVoiceCandidates({ source: d.source, shotIds: group.shotIds, groups: characterGroups });
    const voiceReferenceNotes = buildVoiceReferenceNotes({ candidates: voiceCandidates, maxAudios: autoVoiceMaxAudios });
    for (const groupId of Object.keys(characterGroups)) {
        const character = object(characterGroups[groupId]);
        characterGroups[groupId] = { ...character, voiceEnabled: autoVoiceGroupIds.includes(groupId) };
    }
    let prompt = authored.prompt;
    const boundary = outgoingDirectorBoundary(d, group.id);
    const subjectAssembly = isSubjectPromptAssembly(d.source);
    // Production Shot identity must survive independently of generated/approved keyframe media.
    // H3 renders unbound cells as placeholders; storyboardImageMode controls image references,
    // never the Shot-to-cell mapping itself.
    const storyboardShots = timing.shots.map(shot => {
        const duration = Number(shot.duration || 0);
        if (subjectAssembly) {
            // Subject Prompt v2 owns keyframes on source.shots[].keyframes. The
            // legacy shotInputs projection can be stale or empty and must not
            // override that source (or block an otherwise valid Clip sync).
            const frame = requiredSubjectStoryboardFrame(d, String(shot.id));
            if (!frame || !storyboardImageEnabled(settings, d.assets[String(frame.assetId || frame.id || "")], frame)) return { id: shot.id, duration };
            const binding = bindings.find(ref => (ref.role === "keyframe" || ref.role === "storyboard") && referenceMatchesSubjectFrame(d, frame, ref));
            if (!binding) throw new Error(`镜头 ${shot.id} 绑定的关键帧图片未进入当前分段引用`);
            binding.role = "storyboard";
            return { id: shot.id, referenceBindingId: String(binding.id), duration };
        }
        const input = d.shotInputs[shot.id];
        if (input?.keyframePolicy === "none" || !input?.keyframeAssetId) return { id: shot.id, duration };
        const asset = d.assets[input.keyframeAssetId];
        if (!storyboardImageEnabled(settings, asset)) return { id: shot.id, duration };
        const sourceNodeId = asset?.nodeId || input.keyframeAssetId;
        const binding = bindings.find(ref => ref.sourceNodeId === sourceNodeId);
        if (!binding) throw new Error(`镜头 ${shot.id} 绑定的关键帧图片未进入当前分段引用`);
        binding.role = "storyboard";
        return { id: shot.id, referenceBindingId: String(binding.id), duration };
    });
    const segment: Record<string, any> = { id: segmentId, sourceShotId: timing.shots.map(shot => shot.id).join("~"), title: shots.map(shot => shot.title).join(" / "),
        duration: timing.duration, taskMode, prompt, referenceBindings: bindings,
        // Keep the formal artifact's stable binding order explicit. Otherwise a
        // newly-created Clip can inherit a different order when standalone scene
        // references and derived character-group images are merged by the H3 UI.
        referenceOrder: bindings.map(binding => String(binding.id || "")).filter(Boolean),
        tailFrameContinuation: boundary?.tailFrame === true, motionContextEnabled: boundary?.motionContext === true,
        videoContinuation: boundary?.videoContinuation === true,
        directorEngine: authored.receipt.engine || (authored.receipt.compilationScope as any)?.engine || d.engine, directorSourceHash: authored.sourceHash, styleTemplateId, h3CharacterGroups: characterGroups,
        audioReferenceMode: "auto", autoVoiceGroupIds, voiceReferenceNotes, voiceOverrides: normalizedVoiceOverrides,
        ...(storyboardShots ? { storyboardShots } : {}),
        aspectRatio: settings.videoAspectRatio || object(nodes.find((node: any) => node.id === group.nodeId)?.metadata).aspectRatio || BASE_H3_NODE_METADATA.aspectRatio,
        modelName: /* h3Model || */ object(nodes.find((node: any) => node.id === group.nodeId)?.metadata).modelName
            // A Clip materialised together with its scene node has no node to read from
            // yet. Falling straight to the hard-coded BASE default would stamp a model
            // path that may not exist on this machine; the saved H3 defaults win.
            || object(h3Defaults).modelName
            || BASE_H3_NODE_METADATA.modelName };
    const authoredBindings = segment.referenceBindings;
    applyClipLookSelection(segment, d.source, group.id);
    const preflight = compileReferenceSubmission(project, segment);
    assertReferenceCompilation(preflight);
    // The reference compiler also normalizes labels and may add authored outfit
    // guidance. Those legitimate text changes do not indicate a bad reference
    // mapping. Rebase only Picture ordinals by stable binding identity, then run
    // compilation again with that explicit order so its valid guidance is kept.
    const remappedPrompt = remapPromptPicturesByBinding(prompt, authoredBindings, preflight.references);
    if (remappedPrompt === undefined) {
        const describe = (value: unknown) => enabledImageBindings(value).map((binding, index) => {
            const label = String(binding.label || binding.name || "图片");
            const source = String(binding.sourceNodeId || binding.nodeId || "未知节点");
            const media = String(binding.storageKey || "无媒体身份");
            return `<Picture ${index + 1}> ${label} [${source}; ${media}]`;
        }).join(" → ") || "无图片引用";
        throw new Error(`Segment ${group.id} 的图片引用无法按素材身份唯一对应；源稿：${describe(bindings)}；H3 输入：${describe(preflight.references)}。请修正缺失或重复绑定后重新编译。`);
    }
    segment.prompt = remappedPrompt;
    segment.referenceBindings = preflight.bindings;
    segment.referenceOrder = preflight.bindings.map(binding => String(binding.id || "")).filter(Boolean);
    const normalizedPreflight = compileReferenceSubmission(project, segment);
    assertReferenceCompilation(normalizedPreflight);
    prompt = normalizedPreflight.compiledPrompt;
    segment.prompt = prompt;
    segment.referenceBindings = normalizedPreflight.bindings;
    segment.referenceOrder = normalizedPreflight.bindings.map(binding => String(binding.id || "")).filter(Boolean);
    // Tail frames belong to the source take and are appended by the H3 runtime only.
    const promptSourceMap = promptSourceMapSchema.safeParse((authored.receipt as Record<string, any>).sourceMap);
    segment.productionClipProjection = { targetId: group.id, lookBaselines: segmentLookBaselines(d.source, group.shotIds), sourceHash: authored.sourceHash, artifactId: authored.id, promptHash: authored.sha256,
        promptAssemblyVersion: isSubjectPromptAssembly(d.source) ? 2 : 1, promptSourceMapAvailable: authored.status === "ready" && isSubjectPromptAssembly(d.source) && promptSourceMap.success && promptSourceMap.data.entries.length > 0,
        styleTemplateDeclared: Object.hasOwn(planned, "styleTemplateId"),
        fieldHashes: Object.fromEntries(CLIP_PROJECTION_FIELDS.map(key => [key, clipFieldHash(segment[key])])) };
    const schedule = shotOutfits(d.source, group.shotIds).schedule;
    if (schedule.length) segment.productionClipProjection.shotOutfits = schedule;
    projectReferencePolicy(project, segment, published, group.id);
    segment.productionClipProjection.fieldHashes = Object.fromEntries(CLIP_PROJECTION_FIELDS.map(key => [key, clipFieldHash(segment[key])]));
    segment.productionClipProjection.inputHash = clipInputHash(segment);
    return segment;
}
/** Published content does not replace the model and generation settings saved in the Clip UI. */
export function buildPublishedProductionClip(project: Record<string, any>, published: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], segmentId: string, defaults: Record<string, unknown>, runSettings?: Record<string, unknown>, maxAudiosResolver: MaxAudiosResolver = defaultMaxAudiosResolver, episodeChapters: readonly number[] = []) {
    const node = (project.nodes || []).find((node: any) => node.id === group.nodeId);
    const metadata = object(node?.metadata);
    const saved = (metadata.segments || []).find((clip: any) => clip.id === segmentId);
    if (!saved) throw new Error("已发布 Clip 节点不存在");
    const authored = buildProductionClip(project, published, group, segmentId, runSettings, defaults, maxAudiosResolver, episodeChapters, object(saved).voiceOverrides);
    const runtime = resolveH3Runtime(saved, {}, metadata, defaults).params;
    const contentKeys = new Set(CLIP_PROJECTION_FIELDS.filter(key => key !== "modelName"));
    const settings = Object.fromEntries(H3_PARAM_KEYS.filter(key => !contentKeys.has(key) && runtime[key] !== undefined).map(key => [key, runtime[key]]));
    if (runtime.steps !== undefined) settings.videoSteps = runtime.steps;
    delete settings.steps;
    const segment: Record<string, any> = { ...authored, ...settings, h3ParameterPolicy: "overrides" };
    segment.productionClipProjection.fieldHashes.modelName = clipFieldHash(segment.modelName);
    segment.productionClipProjection.inputHash = clipInputHash(segment);
    return segment;
}

/** Shot membership and timing remain projectable even while the prompt artifact is stale. */
export function formalStoryboardTrack(data: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], existing: Record<string, any>, referenceCatalog: unknown[] = []) {
    const director = data.director;
    if (!director) return undefined;
    const timing = sourceClipTiming(director.source, group);
    if (!timing) return undefined;
    const refs = Array.isArray(existing.referenceBindings) ? existing.referenceBindings as Array<Record<string, any>> : [];
    const isShotFrameBinding = (reference: Record<string, any>) =>
        ["storyboard", "keyframe"].includes(String(reference.role || ""))
        && (reference.mediaType === "image" || reference.type === "image");
    const catalogRefs = referenceCatalog.map(object).filter(reference => isShotFrameBinding(reference) && reference.storageKey);
    // Projection must not mutate the caller's current canvas snapshot while it
    // promotes a Shot keyframe into the corresponding H3 storyboard slot.
    const projectedRefs = refs.map(reference => ({ ...reference }));
    let referencesChanged = false;
    const bindingForArchivedKeyframe = (assetId: string, storageKey: string, sourceNodeId?: string) => {
        const existingBinding = projectedRefs.find(reference => isShotFrameBinding(reference)
            && (Boolean(assetId) && String(reference.assetId || "") === assetId || String(reference.storageKey || "") === storageKey
                && (!sourceNodeId || !reference.sourceNodeId || String(reference.sourceNodeId) === sourceNodeId)));
        if (existingBinding) {
            if (existingBinding.role === "keyframe") {
                // A keyframe is a valid source for its formal Shot; once it fills
                // the H3 track slot, the H3 reference must use the track role.
                existingBinding.role = "storyboard";
                referencesChanged = true;
            }
            return existingBinding;
        }
        const catalog = catalogRefs.find(reference => String(reference.storageKey || "") === storageKey
            && (!sourceNodeId || !reference.sourceNodeId || String(reference.sourceNodeId) === sourceNodeId));
        if (!catalog) return undefined;
        const id = String(catalog.id || catalog.bindingId || "");
        if (!id) return undefined;
        const binding = {
            ...catalog, id, assetId: String(catalog.assetId || id), label: String(catalog.label || catalog.name || id),
            role: "storyboard", tags: Array.isArray(catalog.tags) ? catalog.tags : [], enabled: catalog.enabled !== false,
            usage: String(catalog.usage || "reference"), mediaType: "image",
        };
        projectedRefs.push(binding);
        referencesChanged = true;
        return binding;
    };
    const storyboardShots = timing.shots.map(({ sourceShot: shot, duration }) => {
        const subjectAssembly = isSubjectPromptAssembly(director.source);
        const frame = subjectAssembly ? requiredSubjectStoryboardFrame(director, String(shot.id)) : undefined;
        const input = subjectAssembly ? undefined : director.shotInputs[shot.id];
        const asset = input?.keyframePolicy !== "none" && input?.keyframeAssetId ? director.assets[input.keyframeAssetId] : undefined;
        const subjectFrameAsset = frame ? director.assets[String(frame.assetId || frame.id || "")] : undefined;
        if (!storyboardImageEnabled(data.settings, subjectAssembly ? subjectFrameAsset : asset, frame)) return { id: String(shot.id), duration };
        const priorTrackBindingId = String(subjectFrameAsset?.canvasReferenceBindingId
            || (Array.isArray(existing.storyboardShots) ? existing.storyboardShots : []).find(item => String(object(item).id || "") === String(shot.id))?.referenceBindingId || "");
        const bindToExistingTrackSlot = () => {
            if (!frame || !subjectFrameAsset?.storageKey || !priorTrackBindingId) return undefined;
            const catalog = catalogRefs.find(ref => String(ref.storageKey || "") === String(subjectFrameAsset.storageKey));
            const binding = {
                ...(catalog || {}), id: priorTrackBindingId,
                assetId: String(frame.assetId || frame.id || priorTrackBindingId),
                label: String(catalog?.label || catalog?.name || `Shot ${shot.id} storyboard`),
                role: "storyboard", tags: Array.isArray(catalog?.tags) ? catalog.tags : [],
                enabled: catalog?.enabled !== false, usage: String(catalog?.usage || "reference"), mediaType: "image",
                storageKey: String(subjectFrameAsset.storageKey),
                url: String(catalog?.url || ""),
                sourceNodeId: frame.sourceNode?.nodeId ? String(frame.sourceNode.nodeId) : undefined,
                ...(subjectFrameAsset.manualStoryboardSelection === true ? { mediaBinding: "fixed_archive" } : {}),
            };
            const slotIndex = projectedRefs.findIndex(reference => String(reference.id || "") === priorTrackBindingId);
            if (slotIndex < 0) projectedRefs.push(binding);
            else projectedRefs[slotIndex] = { ...projectedRefs[slotIndex], ...binding };
            referencesChanged = true;
            return binding;
        };
        const frameBinding = frame
            ? bindToExistingTrackSlot()
                || projectedRefs.find(ref => ref.role === "storyboard" && ref.mediaType === "image" && referenceMatchesSubjectFrame(director, frame, ref))
                || (subjectFrameAsset?.storageKey ? bindingForArchivedKeyframe(String(frame.assetId || frame.id || ""), String(subjectFrameAsset.storageKey), subjectFrameAsset.nodeId) : undefined)
            : undefined;
        const binding = subjectAssembly ? frameBinding
            : asset?.storageKey ? bindingForArchivedKeyframe(String(input?.keyframeAssetId || ""), String(asset.storageKey), asset.nodeId) : undefined;
        return { id: String(shot.id), duration, ...(binding?.id ? { referenceBindingId: String(binding.id) } : {}) };
    });
    const priorSlotIds = new Set((Array.isArray(existing.storyboardShots) ? existing.storyboardShots : [])
        .map(item => String(object(item).referenceBindingId || "")).filter(Boolean));
    const currentSlotIds = new Set(storyboardShots.map(shot => shot.referenceBindingId).filter(Boolean));
    const activeRefs = projectedRefs.filter(reference => !isShotFrameBinding(reference)
        || !priorSlotIds.has(String(reference.id || "")) || currentSlotIds.has(String(reference.id || "")));
    if (activeRefs.length !== projectedRefs.length) referencesChanged = true;
    return {
        storyboardModeEnabled: true, storyboardShots, duration: timing.duration,
        ...(referencesChanged ? { referenceBindings: activeRefs } : {}),
    };
}

// Inspect the final merged inputs, including manual text and outfit overrides.
// Keep the editable segment even when its submission is blocked.
function inspectProjectedReferences(project: Record<string, any>, segment: Record<string, any>, result: ReferenceSync) {
    const { compilation } = compileH3Submission(project, segment, normalizeTaskMode(segment.taskMode || segment.mode));
    result.referenceCount = compilation.references.length;
    const error = compilation.issues.find(issue => issue.severity === "error");
    result.status = error ? "blocked" : "ready";
    if (error) result.diagnostics.push({ code: "REFERENCE_INVALID", message: error.message });
}

export function productionClipProjection(project: Record<string, any>, data: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], segmentId: string, existing?: Record<string, any>, overwriteCompiledPrompt = false, h3Defaults?: Record<string, unknown>, maxAudiosResolver: MaxAudiosResolver = defaultMaxAudiosResolver, episodeChapters: readonly number[] = [], allowEmpty = false, refreshReferences = false) {
    const result: ReferenceSync = { targetId: group.id, status: "blocked", referenceCount: 0, diagnostics: [] };
    try {
        // A deliberately applied receipt must go through the three-way merge,
        // even when an empty scaffold already has bindings. Do not rerun a
        // compiler or replace a modern, authored canvas prompt on normal sync.
        const artifact = data.director?.artifacts?.find(item => item.kind === "h3" && item.targetId === group.id);
        const compiled = artifact && !allowEmpty && (overwriteCompiledPrompt
            || (!existing?.promptSourceHash && (existing?.directorEngine || !existing?.productionClipProjection || !existing?.prompt)));
        const direct = compiled ? undefined : sourceDirectSegment(project, data, group, segmentId, existing, h3Defaults, allowEmpty, refreshReferences);
        if (direct) {
            // 单一数据源：直投也必须过覆写投影（excluded 过滤/ additions/排序），否则与编译路径两套口径。
            projectReferencePolicy(project, direct, data, group.id, existing);
            // 投影哈希在覆写后重算：apply 改了 referenceBindings，旧哈希会误判手动编辑/触发无谓重投。
            const proj = object(direct.productionClipProjection);
            if (Object.keys(proj).length) {
                direct.productionClipProjection = { ...proj,
                    fieldHashes: { ...object(proj.fieldHashes), prompt: clipFieldHash(direct.prompt), h3CharacterGroups: clipFieldHash(direct.h3CharacterGroups), referenceBindings: clipFieldHash(direct.referenceBindings), ...(Array.isArray(direct.referenceOrder) ? { referenceOrder: clipFieldHash(direct.referenceOrder) } : {}) },
                    inputHash: clipInputHash(direct) };
            }
            inspectProjectedReferences(project, direct, result);
            result.inputHash = String(object(direct.productionClipProjection).inputHash || "");
            return { segment: direct, result };
        }
        let segment: Record<string, any>;
        try {
            segment = buildProductionClip(project, data, group, segmentId, undefined, h3Defaults, maxAudiosResolver, episodeChapters, object(existing).voiceOverrides);
        } catch (compileError) {
            // 源稿和编译产物都拿不到可投数据：保持 blocked，不动画布现状。
            throw compileError;
        }
        if (Array.isArray(segment.referenceBindings)) {
            // 去重必须发生在合并/对齐之前：后面的 prompt 图片编号对齐、referenceCount
            // 都按这个数组的槽位计算，重复行会让编号整体错开一位。
            segment.referenceBindings = dedupeReferenceBindings(segment.referenceBindings as Array<Record<string, any>>);
        }
        const authoritativeH3Mode = existing ? canonicalH3TaskMode(existing.taskMode ?? existing.mode) : "";
        if (existing && ["t2v", "i2v", "fl2v", "l2v", "ref2va"].includes(authoritativeH3Mode)) {
            // A bound H3 Clip owns its mode. The source-side mode is a synchronized
            // projection and must never make production refreshes flip the user's H3 mode.
            segment.taskMode = authoritativeH3Mode;
            const projection = object(segment.productionClipProjection);
            const fieldHashes = { ...object(projection.fieldHashes), taskMode: clipFieldHash(authoritativeH3Mode) };
            segment.productionClipProjection = { ...projection, fieldHashes, inputHash: clipInputHash(segment) };
        }
        const compiledReferenceBindings = structuredClone(segment.referenceBindings);
        if (existing) {
            // voiceReferenceNotes 由编译/运行时写入，不作为人工字段参与三方合并：重新编译总是以本轮
            // 台词/模型派生出的最新 Note 覆盖旧的运行期值，避免运行后留下的 Note 被当成手工编辑冻结。
            const groups = [["referenceBindings", "storyboardShots", "duration"], ["h3CharacterGroups"],
                ...CLIP_PROJECTION_FIELDS.filter(key => !["referenceBindings", "h3CharacterGroups", "storyboardShots", "duration", "voiceReferenceNotes"].includes(key)).map(key => [key])];
            const nextValues = Object.fromEntries(CLIP_PROJECTION_FIELDS.filter(key => Object.hasOwn(segment, key)).map(key => [key, segment[key]]));
            const baseline = { ...(existing.productionClipProjection?.fieldHashes || initialProjectionBaseline(existing, segment)) };
            // The bound H3 Clip is the mode authority even when an older projection
            // receipt was created from a different source-side mode.
            baseline.taskMode = clipFieldHash(existing.taskMode ?? null);
            // Character image bindings are a projection of the Subject picture choice.
            // A stale H3 reference must not outrank the image selected in the production UI.
            const subjectRegistry = object(data.director?.source).subject_registry;
            const formalSubjects: Array<Record<string, any>> = Array.isArray(subjectRegistry) ? subjectRegistry.map(value => object(value)) : [];
            const formalSubjectIds = new Set(formalSubjects.flatMap(subject => [String(subject.id || ""), String(object(subject.entityRef).id || "")]).filter(Boolean));
            const formalBindingIds = new Set<string>();
            const formalCharacterNodeIds = new Set<string>();
            for (const subject of formalSubjects) {
                for (const binding of (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).map(object)) {
                    if (binding.id) formalBindingIds.add(String(binding.id));
                    const sourceNode = object(binding.sourceNode);
                    if (sourceNode.nodeId) formalCharacterNodeIds.add(String(sourceNode.nodeId));
                }
                const entityRef = object(subject.entityRef);
                if (entityRef.id) formalCharacterNodeIds.add(String(entityRef.id));
            }
            const lookOverrides = object((data.director!.source.segments as Array<Record<string, any>>)
                .find(item => item.id === group.id)?.referenceOverrides).lookOverrides;
            const overriddenLooks = new Map<string, Set<string>>();
            for (const raw of Array.isArray(lookOverrides) ? lookOverrides : []) {
                const { subjectId, fromStorageKey, toStorageKey } = object(raw);
                const keys = overriddenLooks.get(String(subjectId)) ?? new Set<string>();
                keys.add(String(fromStorageKey)); keys.add(String(toStorageKey));
                overriddenLooks.set(String(subjectId), keys);
            }
            const isFormalCharacterReference = (value: unknown) => {
                const reference = object(value), role = String(reference.role || "");
                return formalBindingIds.has(String(reference.pictureBindingId || reference.outfitId || ""))
                    || (String(reference.mediaType || "image") === "image" && role === "other"
                        && overriddenLooks.get(String(reference.subjectId || ""))?.has(String(reference.storageKey || "")))
                    || role.startsWith("character_") && (formalSubjectIds.has(String(reference.subjectId || ""))
                        || formalCharacterNodeIds.has(String(reference.sourceNodeId || reference.nodeId || "")));
            };
            const isFormalCharacterGroup = (value: unknown) => {
                const character = object(value), outfits = Array.isArray(character.outfits) ? character.outfits.map(object) : [];
                return formalSubjectIds.has(String(character.subjectId || ""))
                    || formalCharacterNodeIds.has(String(character.characterNodeId || ""))
                    || outfits.some(outfit => formalBindingIds.has(String(outfit.pictureBindingId || outfit.id || ""))
                        || formalCharacterNodeIds.has(String(outfit.sourceNodeId || "")));
            };
            const groupShotIds = new Set(group.shotIds.map(String));
            const formalShotReferenceNodeIds = new Set((Array.isArray(object(data.director?.source).shots) ? object(data.director?.source).shots as Array<Record<string, any>> : [])
                .filter(shot => groupShotIds.has(String(object(shot).id || "")))
                .flatMap(shot => (Array.isArray(object(shot).reference_requirements) ? object(shot).reference_requirements as Array<Record<string, any>> : [])
                    .filter(reference => object(reference).requiredForSubmission === true)
                    .map(reference => String(object(object(reference).sourceNode).nodeId || "")))
                .filter(Boolean));
            const isFormalShotReference = (value: unknown) => formalShotReferenceNodeIds.has(String(object(value).sourceNodeId || object(value).nodeId || ""));
            const compiledCharacterReferences = segment.referenceBindings.filter(isFormalCharacterReference);
            const compiledShotReferences = segment.referenceBindings.filter(isFormalShotReference);
            if (compiledCharacterReferences.length || compiledShotReferences.length) {
                const currentReferences = Array.isArray(existing.referenceBindings) ? existing.referenceBindings : [];
                const preservedReferences = dedupeReferenceBindings(currentReferences.filter(reference => !isFormalCharacterReference(reference) && !isFormalShotReference(reference)));
                if (overriddenLooks.size && overwriteCompiledPrompt) {
                    // A fresh look compilation owns its whole Picture list,
                    // including ungrouped scene and prop slots. Preserve independent
                    // manual rows, but do not replace the artifact with them.
                    const extraReferences = preservedReferences.filter(reference => !compiledReferenceBindings.some(
                        (authored: Record<string, any>) => referenceBindingMatch(authored, object(reference))));
                    segment.referenceBindings = dedupeReferenceBindings([...compiledReferenceBindings, ...extraReferences]);
                    groups[0] = ["referenceBindings"];
                    groups.push(["storyboardShots", "duration"]);
                } else {
                    segment.referenceBindings = dedupeReferenceBindings([...compiledCharacterReferences, ...compiledShotReferences, ...preservedReferences]);
                }
                baseline.referenceBindings = inputHash(existing.referenceBindings);
            }
            const compiledCharacterGroups = Object.entries(segment.h3CharacterGroups || {}).filter(([, value]) => isFormalCharacterGroup(value));
            if (compiledCharacterGroups.length) {
                const currentGroups = object(existing.h3CharacterGroups);
                const preservedGroups = Object.fromEntries(Object.entries(currentGroups).filter(([, value]) => !isFormalCharacterGroup(value)));
                segment.h3CharacterGroups = { ...preservedGroups, ...Object.fromEntries(compiledCharacterGroups) };
                baseline.h3CharacterGroups = inputHash(existing.h3CharacterGroups);
            }
            // An older projection can leave a stale referenceBindings array marked
            // as manual even while its saved Prompt is still byte-for-byte the
            // compiler output. When that exact Prompt has more Picture/Video/Audio
            // slots than the saved bindings, the array is an incomplete projection.
            // Rebase only referenceBindings from the same artifact; preserve manual
            // storyboard, duration, character-group, and all other field edits.
            if (existing.prompt === segment.prompt && hasMissingPromptReferenceBindings(existing)) {
                baseline.referenceBindings = inputHash(existing.referenceBindings);
                groups[0] = ["referenceBindings"];
            }
            // Older projection receipts may omit a Prompt baseline because the
            // legacy `DRAFT` scaffold was mistaken for authored text. Treat that
            // non-executable scaffold as empty once; preserve substantive manual
            // Prompts through the normal three-way merge.
            if (!hasExecutableH3Prompt(existing.prompt)) baseline.prompt = inputHash(existing.prompt);
            const merged = mergeDirectorInput(existing, segment, baseline, groups);
            const mergedSegment = merged.merged;
            if (Array.isArray(mergedSegment.referenceBindings)) {
                // 合并阶段会把 existing 里的旧行搬回来，重复行若留在这里，
                // 后面的 prompt 槽位对齐会整体错一位。
                mergedSegment.referenceBindings = dedupeReferenceBindings(mergedSegment.referenceBindings as Array<Record<string, any>>);
                // 提示词里的 <Picture N> 按编译产物（artifact.references）的顺序编号。
                // 保留行（故事板、手工参考）现在被追加到末尾，节点侧按数组序号重新编号就会
                // 整体错位（故事板从 P1 变成 P6）。这里按产物顺序重排，产物里没有的行排到末尾。
                if (overwriteCompiledPrompt || !merged.manualFields.includes("referenceBindings")) {
                    mergedSegment.referenceBindings = orderReferenceBindingsByArtifact(
                        mergedSegment.referenceBindings as Array<Record<string, any>>,
                        compiledReferenceBindings,
                    );
                }
                // A full permutation of the same binding identities is a
                // user order, not a new set of references. Honor it before
                // rebasing <Picture N> below. Partial/duplicate/stale orders
                // cannot safely reorder a freshly compiled set.
                const requestedOrder = Array.isArray(existing.referenceOrder) ? existing.referenceOrder.map(String) : [];
                if (overwriteCompiledPrompt && requestedOrder.length === mergedSegment.referenceBindings.length
                    && new Set(requestedOrder).size === requestedOrder.length) {
                    const byId = new Map((mergedSegment.referenceBindings as Array<Record<string, any>>)
                        .map(binding => [String(binding.id || ""), binding]));
                    if (requestedOrder.every(id => id && byId.has(id))) {
                        mergedSegment.referenceBindings = requestedOrder.map(id => byId.get(id)!);
                    }
                }
                // 节点侧最终按 referenceOrder 渲染槽位（而不是数组顺序），
                // 排序后必须把顺序表一起重写，否则换了数组顺序也白搭。
                mergedSegment.referenceOrder = (mergedSegment.referenceBindings as Array<Record<string, any>>)
                    .map(reference => String(object(reference).id || "")).filter(Boolean);
            }
            const preserveManualCharacterGroups = merged.manualFields.includes("h3CharacterGroups");
            const rawCharacterGroups = object(mergedSegment.h3CharacterGroups);
            // Source-backed groups follow formal Subject/Shot usage; preserve only
            // groups that have no exact identity link into the production registry.
            const manualCharacterGroups = preserveManualCharacterGroups
                ? Object.fromEntries(Object.entries(rawCharacterGroups).filter(([, value]) => !isFormalCharacterGroup(value)))
                : undefined;
            // A successfully applied fresh H3 compilation owns the Prompt field.
            // Other Clip inputs still use the normal three-way merge, but an old
            // translated or hand-edited canvas Prompt must not block the new artifact.
            // The formal boundary also owns its outgoing continuation flags: applying
            // the fresh compilation must bring the scene H3 controls back in sync.
            if (overwriteCompiledPrompt) {
                mergedSegment.prompt = segment.prompt;
                mergedSegment.tailFrameContinuation = segment.tailFrameContinuation;
                mergedSegment.motionContextEnabled = segment.motionContextEnabled;
                mergedSegment.videoContinuation = segment.videoContinuation;
            }
            const legacyArtifactBindings = mergedSegment.prompt === segment.prompt &&
                object(segment.productionClipProjection).promptSourceMapAvailable === false ? compiledReferenceBindings : undefined;
            reconcileSubjectImageReferences(mergedSegment, data.director!, group, segment.referenceBindings, legacyArtifactBindings);
            if (preserveManualCharacterGroups) {
                const reconciledGroups = object(mergedSegment.h3CharacterGroups);
                const formalGroups = Object.fromEntries(Object.entries(reconciledGroups).filter(([, value]) => isFormalCharacterGroup(value)));
                const nextGroups = { ...formalGroups, ...(manualCharacterGroups || {}) };
                if (Object.keys(nextGroups).length) mergedSegment.h3CharacterGroups = nextGroups;
                else delete mergedSegment.h3CharacterGroups;
            }
            if (overriddenLooks.size) {
                applySegmentReferenceOverrides(mergedSegment, data.director?.source.segments, group.id);
                applyClipLookSelection(mergedSegment, data.director!.source, group.id);
            }
            if (overwriteCompiledPrompt) {
                // The persisted referenceBindings array may omit character-group rows;
                // H3 appends the selected group outfits after standalone references.
                // Compile that effective H3 view before rebasing the formal artifact tags.
                const hasManualReferences = merged.manualFields.includes("referenceBindings");
                let alignedPrompt: string | undefined;
                try {
                    const effective = compileReferenceSubmission(project, mergedSegment);
                    alignedPrompt = remapPromptPicturesByBinding(segment.prompt, compiledReferenceBindings, effective.references);
                } catch {
                    alignedPrompt = undefined;
                }
                if (alignedPrompt !== undefined) {
                    mergedSegment.prompt = alignedPrompt;
                } else if (hasManualReferences) {
                    // 覆盖集合命中即显式采用：编译对（正文+引用+顺序+角色组）整体生效。
                    // 人工参考改动不再扣住正文——那套保留语义属于未采用的普通同步。
                    mergedSegment.prompt = segment.prompt;
                    mergedSegment.referenceBindings = segment.referenceBindings;
                    mergedSegment.referenceOrder = segment.referenceOrder;
                    mergedSegment.h3CharacterGroups = segment.h3CharacterGroups;
                } else {
                    // Never pair a newly compiled prompt with an unproven slot
                    // order. The caller retains the current editable Clip.
                    throw new Error(`Segment ${group.id} 的新提示词与有效图片槽位无法唯一对应，请核对引用身份后重新应用。`);
                }
            }
            // User-authored panel bindings may survive a three-way merge, but their
            // timing and membership must never replace the current source Shot list.
            const timing = sourceClipTiming(data.director!.source, group);
            if (timing) {
                mergedSegment.storyboardShots = timedStoryboardSlots(timing, mergedSegment.storyboardShots);
                mergedSegment.duration = timing.duration;
            }
            const inputChanged = clipInputHash(existing) !== clipInputHash(mergedSegment);
            const inputOutdated = existing.inputOutdated === true || Boolean(existing.resultStorageKey && inputChanged);
            const conflicts = merged.conflicts.filter(field => canonicalProduction(mergedSegment[field] ?? null) !== canonicalProduction(segment[field] ?? null));
            const manualFields = merged.manualFields.filter(field => canonicalProduction(mergedSegment[field] ?? null) !== canonicalProduction(segment[field] ?? null));
            const projectionGroups = groups.flatMap(fields => fields.includes("referenceBindings")
                ? [["referenceBindings", "prompt"], fields.filter(field => field !== "referenceBindings" && field !== "prompt")]
                : fields.includes("prompt") ? [] : [fields]).filter(fields => fields.length > 0);
            // nextValues 是应用编译时真正写进 Clip 的载荷；它在合并之前就从 segment 上取过一次，
            // 所以必须用去重后的最终数组覆盖，否则重复的环境引用会绕过前面的去重写回画布。
            if (Array.isArray(segment.referenceBindings)) nextValues.referenceBindings = segment.referenceBindings;
            // 段级音色模式：已绑定 H3 Clip 的模式由用户持有（与 taskMode 同构）。auto 的派生列表
            // 每次编译重算，不被三方合并回滚；custom 保留用户逐组开关，不被编译产物覆盖。
            const voiceMode = existing?.audioReferenceMode === "custom" ? "custom" : "auto";
            mergedSegment.audioReferenceMode = voiceMode;
            mergedSegment.autoVoiceGroupIds = Array.isArray(segment.autoVoiceGroupIds) ? segment.autoVoiceGroupIds : [];
            // 段级音色覆写是用户真值：重新编译必须从既有 Clip 原样带回，清掉即恢复自动（沿用本体）。
            const preservedVoiceOverrides = normalizeVoiceOverrides(object(existing).voiceOverrides);
            mergedSegment.voiceOverrides = preservedVoiceOverrides;
            if (voiceMode === "custom") {
                const savedGroups = object(existing?.h3CharacterGroups);
                const currentGroups = object(mergedSegment.h3CharacterGroups);
                mergedSegment.h3CharacterGroups = Object.fromEntries(Object.entries(currentGroups).map(([id, value]) => {
                    const saved = object(savedGroups[id]);
                    return [id, Object.hasOwn(saved, "voiceEnabled") ? { ...object(value), voiceEnabled: saved.voiceEnabled === true } : value];
                }));
            }
            nextValues.audioReferenceMode = voiceMode;
            nextValues.autoVoiceGroupIds = mergedSegment.autoVoiceGroupIds;
            nextValues.voiceOverrides = preservedVoiceOverrides;
            const projection = { ...segment.productionClipProjection,
                nextValues, fieldGroups: projectionGroups, conflicts, manualFields };
            segment = { ...mergedSegment, inputOutdated, productionClipProjection: projection };
            projectReferencePolicy(project, segment, data, group.id,
                !overwriteCompiledPrompt && segment.prompt === existing.prompt ? existing : segment);
            // apply 改了 referenceBindings/referenceOrder：nextValues 里必须同步最终数组，
            // 否则 hasManualProjectionEdits 会把刚投影的内容判成人工改动，下次 prepare 又按旧 nextValues 复活。
            const finalProj = object(segment.productionClipProjection);
            if (Array.isArray(segment.referenceBindings)) {
                segment.productionClipProjection = { ...finalProj,
                    nextValues: { ...object(finalProj.nextValues), ...(overriddenLooks.size ? { h3CharacterGroups: segment.h3CharacterGroups } : {}), referenceBindings: segment.referenceBindings, ...(Array.isArray(segment.referenceOrder) ? { referenceOrder: segment.referenceOrder } : {}) },
                    fieldHashes: { ...object(finalProj.fieldHashes), ...(overriddenLooks.size ? { h3CharacterGroups: clipFieldHash(segment.h3CharacterGroups) } : {}), referenceBindings: clipFieldHash(segment.referenceBindings), ...(Array.isArray(segment.referenceOrder) ? { referenceOrder: clipFieldHash(segment.referenceOrder) } : {}) },
                    inputHash: clipInputHash(segment) };
            }
            if (inputOutdated) group.inputOutdated = true;
            if (conflicts.length) result.diagnostics.push({ code: "MANUAL_INPUT_CONFLICT", message: `存在人工修改与正式源稿冲突，已保留画布输入：${conflicts.join(",")}` });
        }
        // A same-field manual edit stays on the canvas while independent compiler fields
        // still synchronize. The conflict is diagnostic; it does not freeze the whole Clip.
        inspectProjectedReferences(project, segment, result);
        result.inputHash = segment.productionClipProjection.inputHash;
        const compiledPrompt = result.status === "ready" && overwriteCompiledPrompt && compiled && typeof segment.prompt === "string"
            && segment.prompt.trim() && !object(segment.productionClipProjection).conflicts?.includes("prompt")
            ? segment.prompt : undefined;
        return { segment, result, compiledPrompt };
    } catch (error) {
        result.status = "blocked";
        const compilation = error as { code?: string; staleReason?: string };
        result.diagnostics.push({ code: compilation.code === "CLIP_PICTURE_CONFLICT" || compilation.code?.startsWith("COMPILATION_ARTIFACT_") ? compilation.code : "CLIP_INPUT_BLOCKED",
            message: error instanceof Error ? error.message : String(error), ...(compilation.staleReason ? { staleReason: compilation.staleReason } : {}) });
        return { result };
    }
}
function emptyProductionClip(project: Record<string, any>, data: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], segmentId: string, defaults: Record<string, unknown>) {
    const director = data.director!;
    const sourceSegment = (Array.isArray(director.source.segments) ? director.source.segments : []).map(object).find(item => item.id === group.id) || {};
    const timing = sourceClipTiming(director.source, group);
    const shots = timing?.shots.map(item => item.sourceShot) ?? [];
    const storyboardShots = timing ? timedStoryboardSlots(timing, []) : [];
    const sourceSubjects = (Array.isArray(director.source.subject_registry) ? director.source.subject_registry : []).map(object);
    const { subjectsById, subjectIdsBySourceNode } = formalSubjectIndexes(sourceSubjects);
    const presentationsBySubject = new Map<string, Set<string>>();
    const selectedPicturesBySubject = new Map<string, Set<string>>();
    const subjectAssembly = isSubjectPromptAssembly(director.source);
    for (const shot of shots) for (const usage of (Array.isArray(shot.subject_usages) ? shot.subject_usages : []).map(object)) {
        const subjectId = String(usage.subjectId || "");
        if (!subjectsById.has(subjectId)) continue;
        const presentations = presentationsBySubject.get(subjectId) || new Set<string>();
        presentations.add(String(usage.presentation || ""));
        presentationsBySubject.set(subjectId, presentations);
        if (subjectAssembly && usage.presentation === "visible") {
            const selected = selectedPicturesBySubject.get(subjectId) || new Set<string>();
            for (const id of resolveSubjectPictureBindingIds(subjectsById.get(subjectId), usage).bindingIds) selected.add(id);
            selectedPicturesBySubject.set(subjectId, selected);
        }
    }
    const node = (project.nodes || []).find((item: Record<string, any>) => item.id === group.nodeId);
    // A Clip inserted into an established scene node must inherit the scene's
    // execution context from sibling rows: a bare empty row (no bindings, no
    // character groups, default mode) compiles to an empty prompt and forces
    // every workflow to re-bind the Clip by hand. Only formal-source derived
    // mode overrides the sibling-inherited mode; role/usage-based scene and
    // environment bindings are shared, shot-specific storyboard bindings are not.
    // T2V 不提交任何参考素材（reference-contract.validateLimits），所以纯文生视频段不继承场景图：
    // 否则旧 ref2va 分镜的几十张场景图会留在待编译段上，既被 T2V 忽略又触发 9 张图片上限。
    const siblings = (Array.isArray((node?.metadata as Record<string, any> | undefined)?.segments)
        ? (node?.metadata as Record<string, any>).segments : []).map((item: Record<string, any>) => object(item)).filter((item: Record<string, any>) => item.id !== segmentId);
    const inheritedMode = siblings.map((item: Record<string, any>) => String(item.taskMode ?? item.mode ?? "")).find((mode: string) => ["t2v", "i2v", "fl2v", "l2v", "ref2va"].includes(mode)) || "";
    const taskMode = ({ T2VA: "t2v", I2VA: "i2v", FL2VA: "fl2v", L2VA: "l2v", Ref2VA: "ref2va" } as Record<string, string>)[String(sourceSegment.mode)]
        || (inheritedMode || "ref2va");
    const sceneBindings = siblings.flatMap((item: Record<string, any>) => (Array.isArray(item.referenceBindings) ? (item.referenceBindings as Array<Record<string, any>>).map(object) : []))
        .filter((binding: Record<string, any>) => binding.role === "scene" || (Array.isArray(binding.picturePurpose) ? binding.picturePurpose : [binding.usage]).map(String).includes("scene") || String(binding.usage || "") === "scene")
        .filter((binding: Record<string, any>) => binding.id && binding.storageKey);
    const inheritedBindings = taskMode === "t2v" ? [] : dedupeInheritedSceneBindings(sceneBindings);
    const inheritedGroups = siblings.map((item: Record<string, any>) => object(item.h3CharacterGroups)).find((groups: Record<string, any>) => Object.keys(groups).length) || {};
    const scopedInheritedGroups = Object.fromEntries(Object.entries(inheritedGroups).flatMap(([id, value]) => {
        const subjectId = formalSubjectIdForCharacterGroup(value, subjectsById, subjectIdsBySourceNode);
        if (!subjectId) return subjectAssembly ? [] : [[id, value]];
        const presentations = presentationsBySubject.get(subjectId);
        if (!presentations?.has("visible") && !presentations?.has("offscreen_voice")) return [];
        // A pending Clip has no compiler reference manifest yet. Never turn a
        // sibling's full asset catalog into selected images for the new Shot.
        const characterGroup: Record<string, any> = { ...object(value), subjectId };
        if (subjectAssembly) {
            const selected = selectedPicturesBySubject.get(subjectId) || new Set<string>();
            const selectedSnapshots = siblings.flatMap((sibling: Record<string, any>) =>
                Array.isArray(sibling.referenceBindings) ? sibling.referenceBindings.map(object) : [])
                .filter((binding: Record<string, any>) => selected.has(String(binding.pictureBindingId || ""))
                    && String(binding.sourceNodeId || "") === String(characterGroup.characterNodeId || ""));
            characterGroup.outfits = (Array.isArray(characterGroup.outfits) ? characterGroup.outfits : []).map((raw: unknown) => {
                const outfit = object(raw), pictureBindingId = String(outfit.pictureBindingId || outfit.id || "");
                const enabled = selected.has(pictureBindingId) || !outfit.pictureBindingId && selectedSnapshots.some((binding: Record<string, any>) =>
                    binding.outfitId === outfit.id || Boolean(outfit.storageKey && binding.storageKey === outfit.storageKey)
                    || Boolean(!outfit.storageKey && outfit.url && binding.url === outfit.url));
                return { ...outfit, enabled };
            });
            characterGroup.outfitEnabled = characterGroup.outfits.some((outfit: Record<string, any>) => outfit.enabled);
        } else if (!presentations.has("visible")) characterGroup.outfitEnabled = false;
        return [[id, characterGroup]];
    }));
    const segment: Record<string, any> = {
        id: segmentId, sourceShotId: (timing?.shots.map(shot => shot.id) ?? group.shotIds).join("~"), title: shots.map(shot => String(shot.title || shot.id)).join(" / "),
        duration: timing?.duration ?? 0, taskMode, prompt: "", referenceBindings: structuredClone(inheritedBindings),
        storyboardModeEnabled: true, storyboardShots, tailFrameContinuation: false, motionContextEnabled: false,
        directorSourceHash: director.sourceHash, styleTemplateId: sourceSegment.styleTemplateId ?? null,
        h3CharacterGroups: structuredClone(scopedInheritedGroups), aspectRatio: object(node?.metadata).aspectRatio || BASE_H3_NODE_METADATA.aspectRatio,
        modelName: object(node?.metadata).modelName || defaults.modelName || BASE_H3_NODE_METADATA.modelName,
    };
    // 单一数据源：空段继承的场景图也必须过覆写投影，已删场景图不能借新段复活。
    applySegmentReferenceOverrides(segment, director.source.segments, group.id);
    segment.productionClipProjection = { targetId: group.id, lookBaselines: segmentLookBaselines(director.source, group.shotIds), sourceHash: director.sourceHash,
        fieldHashes: Object.fromEntries(CLIP_PROJECTION_FIELDS.map(key => [key, clipFieldHash(segment[key])])) };
    segment.productionClipProjection.inputHash = clipInputHash(segment);
    return segment;
}

/**
 * 编译砍掉后的源稿直投：没有 H3 编译回执时，从 source.segments 把 prompt/referenceBindings
 * 连同 boundary 的尾帧开关投到画布段，让制作台 h3-run 能拿到参考图/提示词/尾帧。
 * 源稿段没有任何可执行数据（prompt 与绑定都空，典型如尚未改编的 ep3）时返回 undefined，
 * 调用方据此保持 blocked，画布段现状不被空壳覆盖——保护未经授权改动的剧集/集。
 */
export function sourceDirectSegment(project: Record<string, any>, data: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number], segmentId: string, existing: Record<string, any> | undefined, h3Defaults: Record<string, unknown> | undefined, allowEmpty = false, refreshReferences = false): Record<string, any> | undefined {
    const director = data.director;
    if (!director) return undefined;
    const source = object(director.source);
    // 段绑定派生以画布实体节点真图为权威，不依赖可被 compile/apply 清空的 director.assets 缓存。
    const storageOverride = entityStorageMap(project.nodes, source);
    const srcSegment = (Array.isArray(source.segments) ? source.segments as Array<Record<string, any>> : [])
        .map(object).find(item => String(item.id || "") === String(group.id));
    if (!srcSegment) return undefined;
    // 提示词唯一权威在画布段 metadata.segments[].prompt：runPrompts 写它，h3-runner 读它。
    // 源稿 segment 按契约不存 prompt（production-contract 禁止该字段，由 Shots 派生），
    // 所以这里不再从 srcSegment.prompt 读——那只会读到空值或历史残留，并在投影时覆盖画布段的正确结果。
    // 投影只从源稿取结构（镜头、时长、模式、尾帧边界），prompt 沿用画布段现有值。
    const canvasPrompt = String(object(existing).prompt || "");
    // Only an imported pre-v2 segment can carry its initial prompt. Neither a
    // saved empty prompt nor a modern source draft may resurrect stale prose.
    const importedPrompt = !existing && !isSubjectPromptAssembly(source) && !allowEmpty ? String(srcSegment.prompt || "") : "";
    const prompt = canvasPrompt.trim() ? canvasPrompt : importedPrompt;
    // 提示词来源哈希＝「写这段提示词时的制作源」：投影只搬运结构，绝不能把它的来源刷新成当前源稿。
    // 之前投影把 directorSourceHash 刷成 live，镜头被改后哈希跟着变，于是旧提示词永远显示「正常」。
    // 规则：画布段已有来源哈希就原样保留（真实出处）；老数据没有时，用本次投影的源稿哈希补一次基线，
    // 不制造假过期；没有提示词的段不带该字段。
    const existingPromptSourceHash = String(object(existing).promptSourceHash || "").trim();
    // 阶段2降级：整集 promptSourceHash 仅作画布对账诊断（非段卡判据）；段状态真值在 episode_segment_prompt_states 事件表。
    const promptSourceHash = prompt ? (existingPromptSourceHash || String(director.sourceHash || "").trim()) : "";
    const sourceBindings = (Array.isArray(srcSegment.referenceBindings) ? srcSegment.referenceBindings : []).map(object)
        .filter(binding => String(binding.storageKey || "").trim());
    // Old source shells have no direct projection data. Counting the canvas
    // itself as source would mark an unchanged legacy Clip ready and wipe its
    // boundary switches even when the source and compiler receipt are missing.
    if (!allowEmpty && !isSubjectPromptAssembly(source) && !srcSegment.referenceOverrides && !sourceBindings.length
        && !importedPrompt.trim() && !existingPromptSourceHash) return undefined;
    // v2 and explicit manual selections own their canvas bindings, including
    // placeholders. A pre-v2 pipeline shell has no such ownership; only its
    // marked prompt bindings survive, and never across a script rewind.
    const rewound = object(director.workflow?.pipelineRewind).to === "script";
    const retain = isSubjectPromptAssembly(source) || Boolean(srcSegment.referenceOverrides)
        || Array.isArray(existing?.referenceOrder) || Boolean(existing?.promptSourceHash)
        || existing?.pipelineReferenceBindings === true && !rewound;
    const keptBindings = (retain && Array.isArray(existing?.referenceBindings) ? existing.referenceBindings : []).map(object);
    let bindings = mergeAutoReferenceBindings(keptBindings, sourceBindings);
    // 重新分镜后新段既无画布绑定也无源稿绑定：此前投影成「零参考图」，段卡只能显示没有图，
    // 要等逐段 LLM 提示词作业跑完才可能补上（实测 ep2/ep4 长时间 0 绑定）。
    // 影策是提交时从镜头结构化引用现算参考图，本地等价做法就在这里按镜头现算一次，
    // 让画布段一拆完就带真实 <Picture N>，后续提示词作业只做保留/增补。
    // 只在「允许投影空段结构」的阶段（script 重拆镜后的 sync）现算：普通投影仍保守，
    // 不改动其它调用方依赖的「源稿空 → blocked」保护。
    if (!bindings.length && allowEmpty) {
        const derived = deriveSegmentReferenceBindings(source, director, String(group.id),
            group.shotIds.map(String), Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [], storageOverride);
        bindings = derived.bindings.filter(binding => String(binding.storageKey || "").trim());
    }
    // 段还没有提示词时，镜头结构化引用才是权威：重拆镜后画布段可能残留「只有一张场景图」的半套绑定
    // （实测 ep1 每段仅场景，派生本应是场景+角色+道具），此时以上面现算结果为准，
    // 只把用户手动加进来、派生不出同类资产的条目按原顺序追加在后，既不丢手选也不留半套。
    if (!String(object(existing).prompt || "").trim()) {
        const derived = deriveSegmentReferenceBindings(source, director, String(group.id),
            group.shotIds.map(String), Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [], storageOverride)
            .bindings.filter(binding => String(binding.storageKey || "").trim());
        if (derived.length) {
            const derivedIds = new Set(derived.map(binding => String(binding.id || "")));
            const derivedAssetIds = new Set(derived.filter(binding => !binding.pictureBindingId).map(binding => String(binding.assetId || "")));
            const derivedPictures = new Set(derived.filter(binding => binding.pictureBindingId).map(binding =>
                JSON.stringify([String(binding.subjectId || ""), String(binding.pictureBindingId)])));
            const extras = bindings.filter(binding => {
                if (!String(binding.storageKey || "").trim() || derivedIds.has(String(binding.id || ""))) return false;
                if (binding.pictureBindingId) return !derivedPictures.has(JSON.stringify([String(binding.subjectId || ""), String(binding.pictureBindingId)]));
                return !derivedAssetIds.has(String(binding.assetId || ""));
            });
            bindings = [...derived, ...extras];
        }
    }
    if (refreshReferences && prompt.trim()) {
        const derived = deriveSegmentReferenceBindings(source, director, String(group.id),
            group.shotIds.map(String), Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [], storageOverride);
        // Only fill empty or new formal slots. Do not replace explicit canvas
        // selections or move existing Picture positions under authored text.
        bindings = mergeAutoReferenceBindings(bindings, derived.bindings.filter(binding => binding.storageKey));
    }
    const looks = shotOutfits(source, group.shotIds);
    const selectedGroups = { ...object(existing?.h3CharacterGroups) };
    if (looks.owners.size) {
        // Reconcile just the affected formal slots even when an authored prompt already exists.
        // Other Subjects, storyboard frames, scene, sound, and unattached manual slots retain their order.
        const selected = deriveSegmentReferenceBindings(source, director, group.id, group.shotIds, source.shots, storageOverride)
            .bindings.filter(row => looks.owners.has(row.subjectId) && row.pictureBindingId && row.storageKey);
        const subjects = (source.subject_registry as Array<Record<string, any>>).map(object);
        const indexes = formalSubjectIndexes(subjects);
        const pictureOwners = new Map(subjects.flatMap(sub => (sub.pictureBindings || []).map((p: any) => [String(p.id), String(sub.id)] as const)));
        const ownerOf = (r: Record<string, any>) => {
            if (String(r.mediaType || "image") !== "image" || ["scene", "environment", "prop", "storyboard", "keyframe", "continuity_anchor"].includes(r.role)) return "";
            return String(r.subjectId && indexes.subjectsById.has(r.subjectId) ? r.subjectId : pictureOwners.get(r.pictureBindingId)
                || formalSubjectIdForCharacterGroup({characterNodeId:r.sourceNodeId}, indexes.subjectsById, indexes.subjectIdsBySourceNode));
        };
        const placed = new Set<string>();
        bindings = bindings.flatMap(row => {
            const owner = ownerOf(row);
            if (!looks.owners.has(owner)) return [row];
            const match = selected.find(item => item.subjectId === owner && (row.pictureBindingId
                ? item.pictureBindingId === row.pictureBindingId : item.storageKey === row.storageKey));
            if (!match || placed.has(match.id)) return [];
            placed.add(match.id);
            return [{ ...row, ...match, id: row.id || match.id, enabled: row.enabled !== false }];
        });
        bindings.push(...selected.filter(item => !placed.has(item.id)));
        for (const sourceNodeId of new Set(selected.map(row => row.sourceNodeId).filter(Boolean))) {
            const refs = selected.filter(row => row.sourceNodeId === sourceNodeId);
            const owners = new Set(refs.map(row => row.subjectId));
            if (owners.size !== 1 || new Set(refs.map(row => row.storageKey)).size !== refs.length) continue;
            const subjectId = refs[0].subjectId;
            const groupEntries = Object.entries(selectedGroups).filter(([, value]) =>
                object(value).characterNodeId === sourceNodeId && formalSubjectIdForCharacterGroup(value, indexes.subjectsById, indexes.subjectIdsBySourceNode) === subjectId);
            if (!groupEntries.length) {
                const node = (project.nodes || []).find((n: Record<string, any>) => n.id === sourceNodeId && n.type === "character");
                const images = object(node?.metadata).characterImages;
                // Missing catalogs (including shared read-through nodes) still have their pinned archived picture.
                if (!node?.metadata?.characterAssetId || !Array.isArray(images) || !images.every(im => im.url && im.storageKey)
                    || refs.some(ref => !images.some(im => im.storageKey === ref.storageKey))) continue;
                const { group: built } = buildCharacterGroupFromExistingNode(node, { subjectId, selectedOutfitStorageKeys: refs.map(ref => ref.storageKey), voiceEnabled: false });
                if (Object.hasOwn(selectedGroups, built.id)) continue;
                groupEntries.push([built.id, built]);
            }
            for (const [id, raw] of groupEntries) {
                const character = object(raw);
                selectedGroups[id] = { ...character, outfits: (Array.isArray(character.outfits) ? character.outfits : []).map((outfit: Record<string, any>) => {
                    const ref = refs.find(ref => ref.storageKey === outfit.storageKey);
                    return ref ? { ...outfit, pictureBindingId: ref.pictureBindingId, picturePurpose: ref.picturePurpose } : outfit;
                }) };
            }
        }

    }
    // 源稿既无可执行提示词也无可用参考图：默认不当作可投数据，保留画布现状（保护未改编集）。
    // script 阶段重拆镜后段本就只有结构、prompt 留给 prompts 阶段填，此时 allowEmpty=true
    // 允许投影空段结构，让 prompts 阶段有 segmentId 可写回。
    if (!prompt && !bindings.length && !allowEmpty && !looks.owners.size) return undefined;
    const outgoing = Array.isArray(director.boundaries) ? outgoingDirectorBoundary(director, group.id) : undefined;
    const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item: any) => String(item.id || "") === String(group.nodeId));
    const taskMode = canonicalH3TaskMode(srcSegment.mode || object(existing).taskMode || object(existing).mode || "ref2va") || "ref2va";
    const timing = sourceClipTiming(source, group);
    const segment: Record<string, any> = {
        id: segmentId, sourceShotId: (timing?.shots.map(shot => shot.id) ?? group.shotIds).join("~"),
        title: String(srcSegment.title || (Array.isArray(source.shots) ? source.shots : []).filter((shot: any) => group.shotIds.includes(String(shot.id))).map((shot: any) => String(shot.title || shot.id)).join(" / ")),
        duration: timing?.duration ?? 0, taskMode, prompt,
        referenceBindings: dedupeReferenceBindings(bindings),
        referenceOrder: bindings.map(binding => String(binding.id || "")).filter(Boolean),
        tailFrameContinuation: outgoing?.tailFrame === true,
        motionContextEnabled: outgoing?.motionContext === true,
        videoContinuation: outgoing?.videoContinuation === true,
        directorSourceHash: String(director.sourceHash || ""),
        ...(existing?.h3CharacterGroups && Array.isArray(object(srcSegment.referenceOverrides).lookOverrides)
            ? { h3CharacterGroups: existing.h3CharacterGroups } : {}),
        storyboardModeEnabled: true,
        storyboardShots: timing ? timedStoryboardSlots(timing, existing?.storyboardShots ?? srcSegment.storyboardShots)
            : undefined,
        aspectRatio: object(existing).aspectRatio || data.settings?.videoAspectRatio || object(node?.metadata).aspectRatio || BASE_H3_NODE_METADATA.aspectRatio,
        modelName: object(node?.metadata).modelName || object(h3Defaults).modelName || BASE_H3_NODE_METADATA.modelName,
    };
    const hasFormalShotUsages = (Array.isArray(source.shots) ? source.shots : []).some((shot: Record<string, any>) =>
        group.shotIds.includes(String(shot.id || "")) && Array.isArray(shot.subject_usages) && shot.subject_usages.length > 0);
    if ((!prompt || looks.owners.size) && hasFormalShotUsages && isSubjectPromptAssembly(source)) {
        // Re-deriving an empty Clip may have appended an old formal snapshot
        // as an extra. Keep the Shot selection, not the stale image.
        if (looks.owners.size || existing?.h3CharacterGroups) segment.h3CharacterGroups = selectedGroups;
        reconcileSubjectImageReferences(segment, director, group);
        const bindingIds = segment.referenceBindings.map((binding: Record<string, any>) => String(binding.id || "")).filter(Boolean);
        segment.referenceOrder = clipReferenceOrder(segment.referenceOrder, bindingIds, segment.h3CharacterGroups);
    }
    applyClipLookSelection(segment, source, group.id);
    if (!segment.storyboardShots) delete segment.storyboardShots;
    // 提示词出处随段一起落地：段状态用它判定「镜头改过、提示词还是旧稿」。
    if (promptSourceHash) segment.promptSourceHash = promptSourceHash;
    segment.productionClipProjection = { targetId: group.id, lookBaselines: segmentLookBaselines(source, group.shotIds), sourceHash: String(director.sourceHash || ""),
        fieldHashes: Object.fromEntries(CLIP_PROJECTION_FIELDS.map(key => [key, clipFieldHash(segment[key])])) };
    if (looks.schedule.length) segment.productionClipProjection.shotOutfits = looks.schedule;
    const conflict = object(existing?.productionClipProjection).outfitPromptConflict;
    if (looks.schedule.length && conflict && conflict === crypto.createHash("sha256").update(prompt).digest("hex")) {
        segment.productionClipProjection.outfitPromptConflict = conflict;
    }
    if (looks.owners.size && existing?.resultStorageKey && clipInputHash(existing) !== clipInputHash(segment)) segment.inputOutdated = true;
    segment.productionClipProjection.inputHash = clipInputHash(segment);
    return segment;
}

function layoutSceneForClip(data: EpisodeProductionData, group: EpisodeProductionData["clipGroups"][number]) {
    const ids = new Set(group.shotIds);
    const scenes = data.director ? productionSceneEntries(data.director.source) : [];
    return scenes.find(scene => scene.shotIds.some(id => ids.has(id)))?.id;
}

/**
 * A Clip row is identified by its own projection target, never by the owner tag of
 * the node that happens to carry it. Nodes copied across episodes (承接迁移) keep the
 * previous episode's owner metadata, and a scene node a user deleted and re-imported
 * loses it entirely; in both cases the production projects nothing while every
 * compiler artifact still reports ready. A node is claimable only when every Clip row
 * it carries belongs to this production, so a shared canvas cannot be hijacked by a
 * neighbour production's targets.
 */
export function claimableProductionClipNodes(project: Record<string, any>, data: EpisodeProductionData, owner: { kind: string; id: string }, preferredNodeIds: ReadonlySet<string> = new Set()) {
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
    const targets = new Set(data.clipGroups.map(group => group.id));
    const carriers = new Map<string, string[]>();
    const foreignOwners = new Set<string>();
    for (const node of nodes) {
        const metadata = object(node.metadata);
        // Archived migration nodes and script/entity nodes never hold live Clip rows.
        if (metadata.productionArchiveLabel) continue;
        const segments = Array.isArray(metadata.segments) ? metadata.segments.map(object) : [];
        const rowTargets = [...new Set(segments.map(segment => String(object(segment.productionClipProjection).targetId || "")).filter(Boolean))];
        if (!rowTargets.length) continue;
        // A node that also holds targets of another production is never adopted: the
        // canvas is genuinely shared and guessing here would move rows across owners.
        if (!rowTargets.every(targetId => targets.has(targetId))) continue;
        const nodeId = String(node.id || "");
        for (const targetId of rowTargets) carriers.set(targetId, [...(carriers.get(targetId) || []), nodeId]);
        if (String(metadata.productionOwnerId || "") !== owner.id || String(metadata.productionOwnerKind || "") !== owner.kind) foreignOwners.add(nodeId);
    }
    const nodeByTarget = new Map<string, string>();
    for (const [targetId, nodeIds] of carriers) {
        if (nodeIds.length === 1) { nodeByTarget.set(targetId, nodeIds[0]!); continue; }
        // A migration copy and the real scene node can both carry the same Clip. The
        // node the layout actually assigns to it is the live one; without that tie-break
        // the Clip reports "ambiguous" and stops syncing entirely.
        const assigned = nodeIds.filter(nodeId => preferredNodeIds.has(nodeId));
        if (assigned.length === 1) nodeByTarget.set(targetId, assigned[0]!);
    }
    const ownershipOperations: CanvasOperation[] = [];
    for (const nodeId of foreignOwners) {
        // Only claim a node that uniquely carries rows this production owns; a
        // contested row keeps reporting unresolved instead of being reassigned.
        if (![...nodeByTarget.values()].includes(nodeId)) continue;
        ownershipOperations.push({ type: "update_node", id: nodeId, metadata: { productionOwnerKind: owner.kind, productionOwnerId: owner.id } });
    }
    return { nodeByTarget, ownershipOperations };
}

/**
 * Project formal Clips onto their scene H3 nodes. A full projection mirrors the
 * whole Clip list, so missing rows are restored; `materializeTargets` additionally
 * gates node creation and every addition inside a Shot-local projection.
 */
// A canvas-only storyboard slot belongs to its Shot. Formal projection alone
// cannot reconstruct it on the opposite row. Work on the original node snapshot
// so either drag direction is independent of the operation application order.
function retainBoundarySlots(track: NonNullable<ReturnType<typeof formalStoryboardTrack>>,
    bindings: Record<string, any>[], peers: Record<string, any>[], onlySelected = false) {
    for (const shot of track.storyboardShots) {
        if (onlySelected && !shot.referenceBindingId) continue;
        const matches = peers.flatMap(peer => (Array.isArray(peer.storyboardShots) ? peer.storyboardShots : [])
            .filter((item: any) => item.id === shot.id && item.referenceBindingId)
            .map((item: any) => ({ peer, id: String(item.referenceBindingId) })));
        if (!matches.length) continue;
        if (matches.length > 1) throw new Error("同一镜头有多个画布图像槽，请先核对归属");
        const { peer, id } = matches[0];
        const prior = (peer.referenceBindings || []).find((item: any) => item.id === id);
        const current = bindings.find(item => item.id === (shot.referenceBindingId || id));
        if (!prior || current && current.storageKey !== prior.storageKey)
            throw new Error("镜头图像绑定缺失或与目标 Clip 冲突，请先核对参考图");
        if (!current) bindings.push({ ...prior, order: bindings.length });
        shot.referenceBindingId = current?.id || id;
    }
}

export function clipInputOperations(project: Record<string, any>, data: EpisodeProductionData, layout: ProductionLayoutPlan,
    defaults: Record<string, unknown> = {}, materializeTargets: ReadonlySet<string> = new Set(), onlyTargets?: ReadonlySet<string>, overwriteCompiledPromptTargets?: ReadonlySet<string>, forceBoundaryTargets?: ReadonlySet<string>, pendingCompilationTargets?: ReadonlySet<string>, maxAudiosResolver: MaxAudiosResolver = defaultMaxAudiosResolver, episodeChapters: readonly number[] = [],
    structure?: { targets: ReadonlySet<string>; freshTargets?: ReadonlySet<string> }) {
    const operations: CanvasOperation[] = [], referenceSync: ReferenceSync[] = [];
    const compiledPrompts = new Map<string, string>();
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
    const pendingNodes = new Map<string, CanvasOperation>();
    const archivePositions: Record<string, any>[] = [];
    const rebuiltTargetByRow = new Map<Record<string, any>, string>();
    const structuralShots = new Set(data.clipGroups.filter(group => structure?.targets.has(group.id)).flatMap(group => group.shotIds));
    const projectedShotIds = (segment: Record<string, any>) => String(segment.sourceShotId
        || object(object(segment.productionClipProjection).nextValues).sourceShotId || "").split("~").filter(Boolean);
    const activeTargets = new Set(data.clipGroups.map(group => group.id));
    const isStructuralOrphan = (segment: Record<string, any>) => {
        const target = String(object(segment.productionClipProjection).targetId || "");
        return Boolean(target && !activeTargets.has(target) && projectedShotIds(segment).some(id => structuralShots.has(id)));
    };
    const retainedProjectedSegments = new Map<string, Set<string>>();
    const unitForGroup = (group: EpisodeProductionData["clipGroups"][number]) => layout.units.find(unit => unit.targets.includes(`segment:${group.id}`) && unit.members.some(member => member.role === "video"));
    // Ownership metadata is a claim, not the identity of a Clip row: fall back to the
    // node that already carries this Clip's projection target before giving up on it.
    const layoutVideoNodeIds = new Set(layout.units.flatMap(unit => unit.members.filter(member => member.role === "video").map(member => String(member.nodeId || ""))).filter(Boolean));
    const claim = claimableProductionClipNodes(project, data, layout.owner, layoutVideoNodeIds);
    const nodeForGroup = (group: EpisodeProductionData["clipGroups"][number]) =>
        group.nodeId || unitForGroup(group)?.members.find(member => member.role === "video")?.nodeId || claim.nodeByTarget.get(group.id);
    // A source repartition can reach compilation after the new Clip IDs were
    // saved but before their H3 projection was updated. Rebind same-node orphan
    // rows by Shot overlap before additions are planned, so a two-Clip boundary
    // adjustment updates the existing two rows instead of appending two more.
    const groupsByNode = new Map<string, EpisodeProductionData["clipGroups"]>();
    for (const group of data.clipGroups) {
        const nodeId = nodeForGroup(group);
        if (!nodeId) continue;
        const groups = groupsByNode.get(nodeId) || [];
        groups.push(group);
        groupsByNode.set(nodeId, groups);
    }
    for (const [nodeId, groups] of groupsByNode) {
        const node = nodes.find(item => String(item.id) === nodeId);
        const segments = Array.isArray(object(node?.metadata).segments) ? object(node?.metadata).segments as Array<Record<string, any>> : [];
        const activeTargetIds = new Set(groups.map(group => group.id));
        // projectDirector hands a same-scene runtime row to one new group on a
        // boundary split. A row already owned by a sibling group (by row id or
        // projection target) must never be offered to another group, or both
        // updates rewrite one segment and the loser's target disappears.
        const siblingOwned = new Set(segments
            .filter(segment => groups.some(group => String(segment.id) === String(group.segmentId || "")
                || String(object(segment.productionClipProjection).targetId || "") === group.id))
            .map(segment => String(segment.id)));
        const candidates = groups.flatMap(group => {
            if ((onlyTargets && !onlyTargets.has(group.id)) || structure?.freshTargets?.has(group.id)) return [];
            const bound = segments.some(segment => String(segment.id) === String(group.segmentId || "")
                || String(object(segment.productionClipProjection).targetId || "") === group.id);
            if (bound) return [];
            const shotSet = new Set(group.shotIds.map(String));
            return segments.flatMap(segment => {
                const projection = object(segment.productionClipProjection), targetId = String(projection.targetId || "");
                if (!targetId || activeTargetIds.has(targetId) || hasActiveH3SegmentTask(segment)) return [];
                if (siblingOwned.has(String(segment.id))) return [];
                const overlap = String(segment.sourceShotId || object(projection.nextValues).sourceShotId || "").split("~").filter(id => shotSet.has(id)).length;
                return overlap ? [{ group, segment, overlap }] : [];
            });
        }).sort((a, b) => b.overlap - a.overlap || String(a.segment.id).localeCompare(String(b.segment.id)) || a.group.id.localeCompare(b.group.id));
        const claimedGroups = new Set<string>(), claimedSegments = new Set<string>();
        for (const candidate of candidates) {
            const segmentId = String(candidate.segment.id || "");
            if (!segmentId || claimedGroups.has(candidate.group.id) || claimedSegments.has(segmentId)) continue;
            candidate.group.nodeId ||= nodeId;
            candidate.group.segmentId = segmentId;
            claimedGroups.add(candidate.group.id);
            claimedSegments.add(segmentId);
        }
    }
    for (const group of data.clipGroups) {
        if (onlyTargets && !onlyTargets.has(group.id)) continue;
        const unit = unitForGroup(group);
        const member = unit?.members.find(member => member.role === "video");
        const nodeId = group.nodeId || member?.nodeId;
        if (!nodeId) continue;
        const segmentId = group.segmentId || stableId("clip", layout.owner.id, group.id);
        const node = nodes.find(item => item.id === nodeId);
        const pendingNode = pendingNodes.get(nodeId);
        const nodeMetadata = pendingNode ? object(pendingNode.metadata) : object(node?.metadata);
        const existingSegments = Array.isArray(nodeMetadata.segments) ? nodeMetadata.segments as Array<Record<string, any>> : [];
        const existing = existingSegments.find(segment => segment.id === segmentId || segment.productionClipProjection?.targetId === group.id);
        // A newly minted target needs its actual row and Shot track immediately.
        // Pending Prompt authoring must only defer prose, never ownership or timing.
        const structural = structure?.targets.has(group.id);
        const formalTiming = structural && data.director ? sourceClipTiming(data.director.source, group) : undefined;
        if (existing?.productionClipProjection?.targetId && data.director && (
            structural && !matchesSourceClipTiming(existing, formalTiming)
            || forceBoundaryTargets?.has(group.id) && existing.productionClipProjection.targetId !== group.id
        )) {
            if (hasActiveH3SegmentTask(existing)) throw new Error("Clip 正在执行任务，请在任务结束后调整边界");
            const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog : [];
            const track = formalStoryboardTrack(data, group, existing, catalog);
            if (!track) throw new Error("Clip 镜头或帧率不完整，无法更新边界");
            const source = data.director.source;
            const derived = deriveSegmentReferenceBindings(source, data.director, group.id, group.shotIds,
                Array.isArray(source.shots) ? source.shots : []).bindings.filter(binding => binding.storageKey);
            const bindings = mergeAutoReferenceBindings(track.referenceBindings ?? existing.referenceBindings, derived);
            const peerIds = new Set(data.clipGroups.filter(item => item.nodeId === nodeId && (forceBoundaryTargets?.has(item.id) || structure?.targets.has(item.id))).map(item => item.segmentId));
            retainBoundarySlots(track, bindings, existingSegments.filter(item => peerIds.has(item.id) || isStructuralOrphan(item)),
                data.settings.storyboardImageMode === "skip");
            const boundary = data.director.boundaries.find(item => item.from === group.id);
            const patch: Record<string, any> = {
                tailFrameContinuation: boundary?.tailFrame === true,
                motionContextEnabled: boundary?.motionContext === true,
                videoContinuation: boundary?.videoContinuation === true,
                ...track, sourceShotId: group.shotIds.join("~"),
                referenceBindings: bindings, referenceOrder: bindings.map(item => item.id),
                directorSourceHash: data.director.sourceHash,
                ...(existing.prompt && !existing.promptSourceHash ? { promptSourceHash: existing.directorSourceHash || existing.productionClipProjection?.sourceHash } : {}),
            };
            applySegmentReferenceOverrides(patch, source.segments, group.id);
            if (track.storyboardShots.some(shot => shot.referenceBindingId && !patch.referenceBindings.some((item: any) => item.id === shot.referenceBindingId)))
                throw new Error("目标 Clip 的引用策略排除了镜头图像，请先核对参考图");
            const projection = object(existing.productionClipProjection);
            const hashes = { ...object(projection.fieldHashes) };
            for (const key of CLIP_PROJECTION_FIELDS) if (Object.hasOwn(patch, key)) hashes[key] = clipFieldHash(patch[key]);
            patch.productionClipProjection = {
                targetId: group.id, lookBaselines: segmentLookBaselines(data.director.source, group.shotIds), sourceHash: data.director.sourceHash, fieldHashes: hashes,
                ...(projection.styleTemplateDeclared ? { styleTemplateDeclared: true } : {}),
            };
            Object.assign(patch, referencePromptEditPatch(project, existing, { ...existing, ...patch }));
            patch.productionClipProjection.inputHash = clipInputHash({ ...existing, ...patch });
            // An old take remains available in version history, never as the new
            // cut's selected output or a source for downstream tail frames.
            const history: Record<string, any>[] = Array.isArray(existing.results) ? existing.results : [];
            if (existing.result && !existing.resultStorageKey && !history.some(item => item.url === existing.result && item.storageKey))
                throw new Error("旧视频尚未归档，请先保存视频后调整边界");
            if (existing.resultStorageKey && !history.some(item => item.storageKey === existing.resultStorageKey)) {
                patch.results = [...history, { storageKey: existing.resultStorageKey, url: existing.result, generationLogId: existing.generationLogId,
                    taskId: existing.runtimeTaskId || existing.parentTaskId, duration: existing.duration }];
            }
            if (existing.resultStorageKey || history.length || existing.result) patch.inputOutdated = true;
            patch.status = "idle";
            operations.push({ type: "update_h3_segment", nodeId, segmentId: existing.id, patch,
                patchDelete: ["resultStorageKey", "result", "tailFrameAnchor", "runtimeTaskId", "taskId", "parentTaskId", "generationLogId",
                    "archivedResultOrigin", "progress", "errorDetails", "cacheFingerprint", "runtimeRunId",
                    "firstPassReady", "firstPassResult", "firstPassStorageKey", "firstPassFingerprint"] });
            if (existing.resultStorageKey && existing.resultStorageKey === nodeMetadata.storageKey) {
                operations.push({ type: "update_node", id: nodeId, metadata: {}, metadataDelete: ["storageKey", "content"] });
            }
            rebuiltTargetByRow.set(existing, group.id);
            const retained = retainedProjectedSegments.get(nodeId) || new Set<string>();
            retained.add(String(existing.id));
            retainedProjectedSegments.set(nodeId, retained);
            continue;
        }
        const pendingCompilation = pendingCompilationTargets?.has(group.id) === true;
        const structuralScaffold = !existing && structural === true;
        // A pending prompt must not hide the structural reference projection.
        // New rows have no executable text to overwrite.

        const projected: ReturnType<typeof productionClipProjection> = pendingCompilation && !structuralScaffold
            ? { result: { targetId: group.id, status: "blocked", referenceCount: 0, diagnostics: [] } }
            : productionClipProjection(project, data, group, segmentId, existing, overwriteCompiledPromptTargets?.has(group.id) === true, defaults, maxAudiosResolver, episodeChapters, structuralScaffold);
        if (existing && forceBoundaryTargets?.has(group.id)) {
            const boundary = data.director?.boundaries.find(item => item.from === group.id);
            const boundaryPatch = {
                tailFrameContinuation: boundary?.tailFrame === true,
                motionContextEnabled: boundary?.motionContext === true,
                videoContinuation: boundary?.videoContinuation === true,
                ...(existing.resultStorageKey ? { inputOutdated: true } : {}),
            };
            if (projected.segment) Object.assign(projected.segment, boundaryPatch);
            else if (existing.tailFrameContinuation !== boundaryPatch.tailFrameContinuation
                || existing.motionContextEnabled !== boundaryPatch.motionContextEnabled
                || existing.videoContinuation !== boundaryPatch.videoContinuation) {
                operations.push({ type: "update_h3_segment", nodeId, segmentId: existing.id, patch: boundaryPatch });
            }
        }
        if (!pendingCompilation) referenceSync.push(projected.result);
        if (projected.compiledPrompt) {
            // Record the final projected text (Picture tags may have been remapped),
            // not just the existence of a ready artifact or a pre-existing prompt.
            compiledPrompts.set(group.id, projected.compiledPrompt);
        }
        // 显式采用编译正文（adoptCompiledPrompts / 位置参数覆盖集合）才清人工标记；
        // 普通同步的 compiledPrompt 恒为空，人工段照旧由三方合并保留。
        const adoptedCompiled = projected.compiledPrompt !== undefined;
        const retained = retainedProjectedSegments.get(nodeId) || new Set<string>();
        if (existing) retained.add(String(existing.id));
        retainedProjectedSegments.set(nodeId, retained);
        if (existing) {
            if (!projected.segment && !pendingCompilation) {
                const storyboard = formalStoryboardTrack(data, group, existing, Array.isArray(project.referenceCatalog) ? project.referenceCatalog : []);
                if (storyboard && (canonicalProduction(existing.storyboardShots || []) !== canonicalProduction(storyboard.storyboardShots)
                    || canonicalProduction(existing.referenceBindings || []) !== canonicalProduction(storyboard.referenceBindings || existing.referenceBindings || [])
                    || Number(existing.duration || 0) !== storyboard.duration || existing.storyboardModeEnabled !== true)) {
                    operations.push({ type: "update_h3_segment", nodeId, segmentId: existing.id, patch: storyboard });
                }
            }
            // 采用编译正文时人工标记必须一起清除：promptSourceHash 会把该段钉回旧稿，
            // promptCustom 会让状态与 UI 继续把它当手工正文。覆盖后两者都归编译器所有。
            const adoptedPatch = adoptedCompiled && projected.segment
                ? { ...projected.segment, promptCustom: false, promptSourceHash: "" } : projected.segment;
            if (projected.segment && (clipInputHash(existing) !== clipInputHash(projected.segment)
                || (projected.segment.promptSourceHash && existing.promptSourceHash !== projected.segment.promptSourceHash)
                || (adoptedCompiled && (existing.promptCustom !== false || String(existing.promptSourceHash || "") !== ""))
                || canonicalProduction(existing.productionClipProjection) !== canonicalProduction(projected.segment.productionClipProjection))) {
                if (pendingNode) nodeMetadata.segments = existingSegments.map(segment => segment.id === existing.id ? adoptedPatch! : segment);
                else operations.push({ type: "update_h3_segment", nodeId, segmentId: existing.id, patch: adoptedPatch });
            }
            continue;
        }
        // A full projection mirrors the whole formal Clip list onto its scene H3
        // node, so a row lost to an earlier scoped projection or a canvas repair is
        // restored by the next compile instead of staying missing forever. A
        // Shot-local projection stays additive: it only materializes the groups its
        // own operation created, and only creates nodes for those.
        if (!materializeTargets.has(group.id) && (onlyTargets || !node)) continue;
        const segment = projected.segment || emptyProductionClip(project, data, group, segmentId, defaults);
        retained.add(String(segment.id));
        if (pendingNode) {
            nodeMetadata.segments = [...existingSegments, segment];
            pendingNode.metadata = nodeMetadata;
        } else if (node) {
            operations.push({ type: "add_h3_segment", nodeId, segment });
        } else {
            if (!member || !unit) continue;
            const sceneId = unit.sceneId || layoutSceneForClip(data, group);
            const scene = sceneId && data.director ? productionSceneEntries(data.director.source).find(item => item.id === sceneId) : undefined;
            const metadata = { ...createH3NodeMetadata(defaults, { segments: [segment] }), productionOwnerKind: layout.owner.kind, productionOwnerId: layout.owner.id, ...(sceneId ? { productionSceneId: sceneId } : {}), productionLayoutUnitId: unit.id, productionLayoutBounds: unit.bounds.size };
            const operation = { type: "add_node", id: nodeId, nodeType: member.nodeType, title: `${scene?.title || sceneId || "场次"} · H3`, position: member.position, width: member.size.width, height: member.size.height, metadata } as Extract<CanvasOperation, { type: "add_node" }>;
            pendingNodes.set(nodeId, operation);
            operations.push(operation);
        }
    }
    // A Shot/Clip-local edit still reconciles the whole timeline on each H3 node
    // it touched, so every current formal Clip on those nodes is retained.
    const touchedNodeIds = onlyTargets
        ? new Set(data.clipGroups.filter(group => onlyTargets.has(group.id)).map(nodeForGroup).filter((id): id is string => Boolean(id)))
        : null;
    if (touchedNodeIds) {
        for (const nodeId of touchedNodeIds) {
            const node = nodes.find(item => String(item.id) === nodeId);
            const segments = Array.isArray(object(node?.metadata).segments) ? object(node?.metadata).segments as Array<Record<string, any>> : [];
            const retained = retainedProjectedSegments.get(nodeId) || new Set<string>();
            for (const group of data.clipGroups) {
                if (nodeForGroup(group) !== nodeId) continue;
                const expectedId = group.segmentId || stableId("clip", layout.owner.id, group.id);
                if (segments.some(segment => String(segment.id || "") === expectedId)) retained.add(expectedId);
            }
            retainedProjectedSegments.set(nodeId, retained);
        }
    }
    // A production H3 node is a projection of its current formal Clip groups. Earlier
    // compiles could leave projected segments behind after Clips were merged/split or
    // moved to another node; they then appeared as extra timeline segments. Reconcile
    // only compiler-owned segments, leaving manual H3 segments and their authored work intact.
    const managedNodeIds = new Set([...retainedProjectedSegments.keys()]);
    const currentProductionShotIds = new Set(data.clipGroups.flatMap(group => group.shotIds.map(String)));
    for (const node of nodes) {
        const nodeId = String(node.id || "");
        const metadata = object(node.metadata);
        if (!nodeId || pendingNodes.has(nodeId) || metadata.productionArchiveLabel
            || metadata.productionOwnerId !== layout.owner.id || metadata.productionOwnerKind !== layout.owner.kind) continue;
        // A scoped projection never reconciles nodes outside its targets. Sweeping
        // them here would leave their intact Clips with an empty retain set and
        // delete them as orphans on an unrelated Shot edit.
        if (touchedNodeIds && !touchedNodeIds.has(nodeId)
            && !(Array.isArray(metadata.segments) && metadata.segments.some(isStructuralOrphan))) continue;
        managedNodeIds.add(nodeId);
    }
    for (const nodeId of managedNodeIds) {
        if (pendingNodes.has(nodeId)) continue;
        const node = nodes.find(item => String(item.id) === nodeId);
        if (!node) continue;
        const segments = Array.isArray(object(node.metadata).segments) ? object(node.metadata).segments as Array<Record<string, any>> : [];
        const retained = retainedProjectedSegments.get(nodeId) || new Set<string>();
        for (const segment of segments) {
            const projection = object(segment.productionClipProjection);
            if (!Object.keys(projection).length || retained.has(String(segment.id || ""))) continue;
            const structuralOrphan = isStructuralOrphan(segment);
            if (structure && onlyTargets && !structuralOrphan) continue;
            if (structuralOrphan && hasActiveH3SegmentTask(segment)) throw new Error("旧 Clip 正在执行任务，请在任务结束后重组");
            const manuallyChanged = hasManualProjectionEdits(segment);
            const supersededByCurrentProduction = String(segment.sourceShotId || object(projection.nextValues).sourceShotId || "")
                .split("~").some(shotId => currentProductionShotIds.has(shotId));
            // The segment is no longer part of the active production timeline.
            // Deleting its node entry leaves completed media/task history intact.
            // A completed manual row is still retired when its Shot range has
            // been repartitioned into current formal Clips; otherwise it would
            // remain as a duplicate active Clip after the new rows are applied.
            // Rows without a current replacement, plus active tasks, stay put.
            if (manuallyChanged && !supersededByCurrentProduction || hasActiveH3SegmentTask(segment)) continue;
            if (structuralOrphan && (segment.result || segment.resultStorageKey || segment.results?.length)) {
                const metadata = object(node.metadata);
                const archiveKey = stableId("retired-clip", layout.owner.id, nodeId, String(segment.id));
                let id = archiveKey;
                for (let version = 2; nodes.some(item => item.id === id); version++) id = `${archiveKey}-${version}`;
                const width = Number(node.width || 1960), height = Number(node.height || 1080);
                const position = productionNodePosition([...nodes, ...archivePositions], {
                    x: Number(object(node.position).x || 0), y: Number(object(node.position).y || 0) + height + 96,
                }, width, height);
                archivePositions.push({ position, width, height });
                operations.push({ type: "add_node", id, nodeType: String(node.type),
                    title: `${String(segment.title || node.title || "Clip")} · 原视频归档`, position, width, height,
                    metadata: { ...createH3NodeMetadata(defaults), segments: [segment],
                        productionOwnerId: layout.owner.id, productionOwnerKind: layout.owner.kind,
                        productionArchiveLabel: REGROUPED_CLIP_ARCHIVE_LABEL },
                });
                if (segment.resultStorageKey && segment.resultStorageKey === metadata.storageKey)
                    operations.push({ type: "update_node", id: nodeId, metadata: {}, metadataDelete: ["storageKey", "content"] });
            }
            operations.push({ type: "delete_h3_segment", nodeId, segmentId: String(segment.id || "") });
        }
    }
    // H3 keeps insertion order when a formal Clip changes its stable segment ID.
    // Reconcile projected rows to the production group order after additions and
    // orphan cleanup, while leaving any manually created H3 rows untouched.
    for (const nodeId of managedNodeIds) {
        if (pendingNodes.has(nodeId)) continue;
        const node = nodes.find(item => String(item.id) === nodeId);
        if (!node) continue;
        const original = Array.isArray(object(node.metadata).segments) ? object(node.metadata).segments as Array<Record<string, any>> : [];
        const removed = new Set(operations.filter(operation => operation.type === "delete_h3_segment" && String(operation.nodeId) === nodeId)
            .map(operation => String(operation.segmentId || "")));
        const simulated = original.filter(segment => !removed.has(String(segment.id || "")));
        for (const operation of operations) if (operation.type === "add_h3_segment" && String(operation.nodeId) === nodeId) simulated.push(object(operation.segment));
        const groupOrder = new Map(data.clipGroups.filter(group => nodeForGroup(group) === nodeId).map((group, index) => [group.id, index]));
        if (simulated.some(segment => !groupOrder.has(String(object(segment.productionClipProjection).targetId || "")))) continue;
        const ordered = [...simulated].sort((left, right) => groupOrder.get(String(object(left.productionClipProjection).targetId))! - groupOrder.get(String(object(right.productionClipProjection).targetId))!);
        for (let index = 0; index < ordered.length; index++) {
            const wantedId = String(ordered[index].id || ""), currentId = String(simulated[index]?.id || "");
            if (!wantedId || wantedId === currentId) continue;
            operations.push({ type: "move_h3_segment", nodeId, segmentId: wantedId, beforeSegmentId: currentId });
            const from = simulated.findIndex(segment => String(segment.id || "") === wantedId);
            if (from >= 0) {
                const [moved] = simulated.splice(from, 1);
                const to = simulated.findIndex(segment => String(segment.id || "") === currentId);
                if (to >= 0) simulated.splice(to, 0, moved);
            }
        }
    }
    // Self-heal ownership drift first: an adopted node must be bound by its owner tag
    // on the next read, so projection stops depending on the carrier fallback alone.
    return { operations: [...claim.ownershipOperations, ...operations], referenceSync, compiledPrompts };
}

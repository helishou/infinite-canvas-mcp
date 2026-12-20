import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import type { H3Ref, H3Segment, H3StoryboardShot } from "../types";
import { readH3PromptSection, replaceH3PromptSection } from "../../../../../canvas-agent/src/plugins/minimax-h3/prompt-sections";
import type { H3PromptSection } from "../../../../../canvas-agent/src/plugins/minimax-h3/prompt-sections";
import { stripDuplicateTransition } from "../../../../../canvas-agent/src/plugins/minimax-h3/prompt-rules";
import { orderStoryboardReferencesFirst, remapPictureTags } from "../../../../../canvas-agent/src/canvas/storyboard-reference-order";
import { isClipStoryboardFrame } from "../../../../../canvas-agent/src/canvas/reference-contract";
import { sameRef } from "./h3-compatibility";
import { storyboardShotLabelMarkers } from "./h3-storyboard-markers";
import { inferReferenceRole, refsForSegment, refsForSubmission, withSegmentRefs } from "./h3-data";

export const H3_STORYBOARD_MIN_DURATION = 0.5;

export function supportsStoryboardTrack(segment: H3Segment) {
    const mode = String(segment.taskMode || segment.mode || "ref2va");
    return mode !== "t2v" && mode !== "i2v" && mode !== "fl2v";
}

export function storyboardRefsForSegment(segment: H3Segment) {
    return refsForSegment(segment).filter((ref) => ref.type === "image" && inferReferenceRole(ref) === "storyboard");
}

export function alignStoryboardReferenceOrder(segment: H3Segment) {
    const refs = refsForSegment(segment);
    const ordered = orderStoryboardReferencesFirst(refs,
        (segment.storyboardShots || []).flatMap((shot) => shot.referenceBindingId ? [shot.referenceBindingId] : []),
        (ref) => ref.bindingId, (ref) => ref.type === "image" && inferReferenceRole(ref) === "storyboard");
    return ordered.some((ref, index) => ref.bindingId !== refs[index]?.bindingId) ? withSegmentRefs(segment, ordered) : segment;
}

export function isStoryboardModeEnabled(segment: H3Segment) {
    return segment.storyboardModeEnabled ?? (segment.storyboardShots !== undefined || storyboardRefsForSegment(segment).length > 0);
}

const isTrackFrame = (ref: H3Ref) => ref.enabled !== false && ref.type === "image"
    && ["storyboard", "keyframe"].includes(inferReferenceRole(ref));

export function storyboardTrackItems(segment: H3Segment, allRefs = refsForSegment(segment)) {
    const frames = allRefs.filter(isTrackFrame);
    const refsByBindingId = new Map(frames.flatMap((ref) => ref.bindingId ? [[ref.bindingId, ref] as const] : []));
    // Only historical storyboard-role refs imply a legacy slot. A Clip keyframe must
    // have an explicit Shot binding to enter the timed lane, even when it is a first/last frame.
    const shots: H3StoryboardShot[] = segment.storyboardShots ?? frames.filter(ref => inferReferenceRole(ref) === "storyboard").map((ref, index) => ({
        id: ref.bindingId || `legacy-storyboard-${index}`,
        referenceBindingId: ref.bindingId,
        duration: segment.storyboardDurations?.[ref.bindingId || ""],
    }));
    // An explicit storyboardShots list is the slot structure. Unbound storyboard
    // references stay available as draft material; appending them here invents
    // phantom Shots beyond the Clip's actual Shot list.
    const allShots = shots;
    const clipDuration = Math.max(0.5, Number(segment.duration || 1));
    const raw = allShots.map((shot) => {
        const value = Number(shot.duration || segment.storyboardDurations?.[shot.referenceBindingId || shot.id] || 0);
        return Number.isFinite(value) ? Math.max(0, value) : 0;
    });
    const storedSum = raw.reduce((sum, duration) => sum + duration, 0);
    const base = raw.map((duration) => duration > 0 ? duration : allShots.length ? Math.max(0, clipDuration - storedSum) / allShots.filter((_, index) => raw[index] <= 0).length : 0);
    const baseSum = base.reduce((sum, duration) => sum + duration, 0);
    const ratio = baseSum > 0 && Math.abs(baseSum - clipDuration) > 1e-6 ? clipDuration / baseSum : 1;
    let start = 0;
    return allShots.map((shot, index) => {
        const duration = base[index] * ratio;
        const item = { ...shot, ref: shot.referenceBindingId ? refsByBindingId.get(shot.referenceBindingId) : undefined, start, end: start + duration, duration };
        start += duration;
        return item;
    });
}

/** Clip-wide frame references are editable previews, not timed Shots or new runtime inputs. */
export function unboundClipFrames(refs: H3Ref[], items: ReturnType<typeof storyboardTrackItems>) {
    const occupied = new Set(items.flatMap(item => item.referenceBindingId ? [item.referenceBindingId] : []));
    return refs.filter(ref => ref.enabled !== false && !occupied.has(ref.bindingId || "")
        && isClipStoryboardFrame({ mediaType: ref.type, role: inferReferenceRole(ref), usage: ref.usage }));
}

export function clipFrameAnchorLabel(ref: H3Ref) {
    return ref.usage === "first_frame" ? "Clip 首帧" : ref.usage === "last_frame" ? "Clip 尾帧"
        : inferReferenceRole(ref) === "storyboard" ? "Clip 分镜参考" : "Clip 关键帧";
}

function shotsFromItems(items: ReturnType<typeof storyboardTrackItems>): H3StoryboardShot[] {
    return items.map(({ id, ref, duration }) => ({ id, duration, ...(ref?.bindingId ? { referenceBindingId: ref.bindingId } : {}) }));
}

export function addStoryboardShot(segment: H3Segment) {
    const items = storyboardTrackItems(segment);
    const donor = items.at(-1);
    if (donor && donor.duration < H3_STORYBOARD_MIN_DURATION * 2) return segment;
    const duration = donor ? donor.duration / 2 : Math.max(0.5, Number(segment.duration || 1));
    const shots = shotsFromItems(items);
    if (donor) shots[shots.length - 1] = { ...shots[shots.length - 1], duration };
    shots.push({ id: `storyboard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, duration });
    return { ...segment, storyboardModeEnabled: true, storyboardShots: shots };
}

export function insertStoryboardShotAfter(segment: H3Segment, afterId: string) {
    const items = storyboardTrackItems(segment);
    const index = items.findIndex((item) => item.id === afterId);
    if (index < 0) return segment;
    const donor = items[index];
    if (donor.duration < H3_STORYBOARD_MIN_DURATION * 2) return segment;
    const duration = donor.duration / 2;
    const shots = shotsFromItems(items);
    shots[index] = { ...shots[index], duration };
    shots.splice(index + 1, 0, { id: `storyboard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, duration });
    return { ...segment, storyboardModeEnabled: true, storyboardShots: shots };
}

export function removeStoryboardShot(segment: H3Segment, shotId: string) {
    const items = storyboardTrackItems(segment);
    const target = items.find((item) => item.id === shotId);
    if (!target) return segment;
    const targetIndex = items.findIndex((item) => item.id === shotId);
    const remaining = items.filter((item) => item.id !== shotId);
    const recipientId = items[targetIndex + 1]?.id || items[targetIndex - 1]?.id;
    const merged = remaining.map((item) => item.id === recipientId ? { ...item, duration: item.duration + target.duration } : item);
    // 删分镜卡就是删这张分镜图：必须把它的引用一起摘掉。
    // 旧实现只把 role 改成 other，素材就「从分镜轨掉进 ref 区」，用户还得再删一次。
    const refs = target.ref?.bindingId
        ? refsForSegment(segment).filter((ref) => ref.bindingId !== target.ref?.bindingId)
        : refsForSegment(segment);
    const durations = { ...(segment.storyboardDurations || {}) };
    if (target.ref?.bindingId) delete durations[target.ref.bindingId];
    const updated = withSegmentRefs({ ...segment, storyboardDurations: durations }, refs);
    return { ...updated, storyboardModeEnabled: true, storyboardShots: shotsFromItems(merged) };
}

/**
 * 被替换的引用曾经挂在某张分镜卡上时，把这张卡改绑到替换后的 bindingId，
 * 卡片位置、序号与时长分配都保持不变（角色组替换这类拿不到原 bindingId 的分支走这里）。
 */
export function rebindStoryboardShot(segment: H3Segment, oldBindingId: string | undefined, nextBindingId: string | undefined, duration?: number): H3Segment {
    if (!oldBindingId || !nextBindingId || oldBindingId === nextBindingId) return segment;
    // 只改写已存下来的 storyboardShots：不再从 storyboardTrackItems 取（它会自动把未挂载的分镜
    // 引用追加到末尾，换图后会和改绑后的原卡片重复出现一张）。
    const stored = segment.storyboardShots;
    if (!stored?.some((shot) => shot.referenceBindingId === oldBindingId)) return segment;
    const storyboardShots = stored.map((shot) => shot.referenceBindingId === oldBindingId ? { ...shot, referenceBindingId: nextBindingId } : shot);
    const storyboardDurations = { ...(segment.storyboardDurations || {}) };
    // 替换前原分镜卡的时长由调用方带进来：引用已在前面被摘掉，这里拿不到原值。
    const inherited = duration ?? storyboardDurations[oldBindingId];
    if (inherited !== undefined) storyboardDurations[nextBindingId] = inherited;
    delete storyboardDurations[oldBindingId];
    return withSegmentRefs({ ...segment, storyboardShots, storyboardDurations }, refsForSegment(segment));
}

/**
 * 自愈：storyboardShots 里指向已不存在 / 已不是分镜职责引用的 bindingId（旧版本替换或删除留下的
 * 孤儿），清掉标记让这一格变成干净的「单击绑图」空卡，而不是永远读不到素材的坏卡。
 */
export function dropUnboundStoryboardReferences(segment: H3Segment): H3Segment {
    const shots = segment.storyboardShots;
    if (!shots?.length) return segment;
    const ids = new Set(refsForSegment(segment).filter(isTrackFrame).flatMap((ref) => ref.bindingId ? [ref.bindingId] : []));
    if (!shots.some((shot) => shot.referenceBindingId && !ids.has(shot.referenceBindingId))) return segment;
    return {
        ...segment,
        storyboardShots: shots.map((shot) => shot.referenceBindingId && !ids.has(shot.referenceBindingId)
            ? { id: shot.id, duration: shot.duration }
            : shot),
    };
}

export function removeStoryboardImageReference(segment: H3Segment, reference: H3Ref, shotId?: string) {
    if (!isTrackFrame(reference) || (inferReferenceRole(reference) !== "storyboard" && !shotId)) return segment;
    const refs = refsForSegment(segment);
    // A single archive can fill several independent slots. Select a binding, not every use of its media.
    const candidates = refs.filter(ref => isTrackFrame(ref) && inferReferenceRole(ref) === inferReferenceRole(reference)
        && (reference.bindingId ? ref.bindingId === reference.bindingId : sameRef(ref, reference)));
    if (candidates.length !== 1) return segment;
    const target = candidates[0];
    // Materialize legacy, reference-derived slots before clearing the image; the Shot must survive.
    const shots = segment.storyboardShots ?? shotsFromItems(storyboardTrackItems(segment));
    if (shotId && !shots.some(shot => shot.id === shotId && shot.referenceBindingId === target.bindingId)) return segment;
    const storyboardShots = shots.map(shot => (!shotId || shot.id === shotId) && shot.referenceBindingId === target.bindingId
        ? { id: shot.id, duration: shot.duration ?? segment.storyboardDurations?.[target.bindingId!] }
        : shot);
    // When opened from a Shot, another slot may still own the very same binding.
    if (storyboardShots.some(shot => shot.referenceBindingId === target.bindingId))
        return { ...segment, storyboardShots };
    const storyboardDurations = { ...(segment.storyboardDurations || {}) };
    if (target.bindingId) delete storyboardDurations[target.bindingId];
    const updated = withSegmentRefs(segment, refs.filter(ref => ref !== target));
    return { ...updated, storyboardDurations, storyboardModeEnabled: true, storyboardShots };
}

export function setStoryboardMode(segment: H3Segment, enabled: boolean) {
    const withRefs = withSegmentRefs(segment, refsForSegment(segment));
    return { ...withRefs, storyboardModeEnabled: enabled };
}

export function setStoryboardBoundary(segment: H3Segment, index: number, leftDuration: number) {
    const items = storyboardTrackItems(segment);
    const left = items[index];
    const right = items[index + 1];
    if (!left || !right || left.duration + right.duration < H3_STORYBOARD_MIN_DURATION * 2) return segment;
    const nextLeft = Math.max(H3_STORYBOARD_MIN_DURATION, Math.min(left.duration + right.duration - H3_STORYBOARD_MIN_DURATION, leftDuration));
    const storyboardShots = shotsFromItems(items);
    storyboardShots[index] = { ...storyboardShots[index], duration: nextLeft };
    storyboardShots[index + 1] = { ...storyboardShots[index + 1], duration: left.duration + right.duration - nextLeft };
    return {
        ...segment,
        storyboardShots,
    };
}

export function reorderStoryboardShots(segment: H3Segment, sourceId: string, targetId: string) {
    const storyboard = storyboardTrackItems(segment);
    const from = storyboard.findIndex((item) => item.id === sourceId);
    const to = storyboard.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0 || from === to) return segment;
    const reordered = [...storyboard];
    [reordered[from], reordered[to]] = [reordered[to], reordered[from]];
    return alignStoryboardReferenceOrder({ ...segment, storyboardShots: shotsFromItems(reordered) });
}

/** Move a storyboard card (and its bound image reference) between clips. */
export function moveStoryboardShotBetweenSegments(source: H3Segment, target: H3Segment, sourceId: string, targetId?: string) {
    const sourceItems = storyboardTrackItems(source);
    const sourceItem = sourceItems.find((item) => item.id === sourceId);
    if (!sourceItem?.ref?.bindingId) return { source, target };
    const sourceRef = sourceItem.ref;
    const targetItems = storyboardTrackItems(target);
    const insertionIndex = targetId ? Math.max(0, targetItems.findIndex((item) => item.id === targetId)) : targetItems.length;
    const targetRefs = refsForSegment(target);
    const movedRef = sourceRef;
    const nextTargetRefs = targetRefs.some((ref) => sameRef(ref, movedRef)) ? targetRefs : [...targetRefs, movedRef];
    const targetShot = { id: `storyboard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, duration: sourceItem.duration, referenceBindingId: movedRef.bindingId };
    const targetShots: H3StoryboardShot[] = [...targetItems.map(({ id, duration, referenceBindingId }) => ({ id, duration, ...(referenceBindingId ? { referenceBindingId } : {}) }))];
    targetShots.splice(Math.min(insertionIndex, targetShots.length), 0, targetShot);
    const nextTarget = alignStoryboardReferenceOrder(withSegmentRefs({ ...target, storyboardModeEnabled: true, storyboardShots: targetShots }, nextTargetRefs));
    const nextSourceItems = sourceItems.filter((item) => item.id !== sourceId);
    const nextSourceRefs = refsForSegment(source).map((ref) => ref.bindingId === sourceRef.bindingId ? { ...ref, role: "other" as const } : ref);
    const nextSource = alignStoryboardReferenceOrder(withSegmentRefs({ ...source, storyboardModeEnabled: true, storyboardShots: shotsFromItems(nextSourceItems) }, nextSourceRefs));
    return { source: nextSource, target: nextTarget };
}

export function swapStoryboardReferences(segment: H3Segment, sourceBindingId: string, targetBindingId: string) {
    const storyboard = storyboardTrackItems(segment);
    const from = storyboard.findIndex((item) => item.ref?.bindingId === sourceBindingId);
    const to = storyboard.findIndex((item) => item.ref?.bindingId === targetBindingId);
    if (from < 0 || to < 0 || from === to) return segment;
    const swapped = [...storyboard];
    [swapped[from], swapped[to]] = [swapped[to], swapped[from]];
    return { ...segment, storyboardShots: shotsFromItems(swapped) };
}

// 给空分镜绑定一张参考图：图片记为 storyboard 职责并补 bindingId，分镜记下 referenceBindingId。
// 同一素材已在本 Clip 其它参考里时直接改绑复用，不重复添加。
export function assignStoryboardShotRef(segment: H3Segment, shotId: string, ref: H3Ref) {
    const items = storyboardTrackItems(segment);
    if (!items.some((item) => item.id === shotId)) return segment;
    const refs = refsForSegment(segment);
    const existing = refs.find((item) => item.type === "image" && (ref.bindingId ? item.bindingId === ref.bindingId : item.url === ref.url));
    const bindingId = existing?.bindingId || `binding-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const nextRefs = existing
        ? refs.map((item) => item === existing ? { ...item, role: "storyboard" as const, ...(item.bindingId ? {} : { bindingId }) } : item)
        : [...refs, { ...ref, type: "image" as const, role: "storyboard" as const, bindingId }];
    const storyboardShots = items.map((item) => item.id === shotId
        ? { id: item.id, duration: item.duration, referenceBindingId: bindingId }
        : { id: item.id, duration: item.duration, ...(item.ref?.bindingId ? { referenceBindingId: item.ref.bindingId } : {}) });
    return alignStoryboardReferenceOrder(withSegmentRefs({ ...segment, storyboardModeEnabled: true, storyboardShots }, nextRefs));
}

/** Bind a group at one storyboard card and insert its remaining frames immediately after it. */
export function assignStoryboardShotRefs(segment: H3Segment, shotId: string, refs: H3Ref[]): H3Segment {
    const images = refs.filter((ref, index) => ref.type === "image" && (ref.url || ref.storageKey)
        && refs.findIndex((other) => other.type === "image" && sameRef(other, ref)) === index);
    if (!images.length) return segment;
    if (images.length === 1) return assignStoryboardShotRef(segment, shotId, images[0]);
    const items = storyboardTrackItems(segment);
    const targetIndex = items.findIndex((item) => item.id === shotId);
    if (targetIndex < 0 || items.length + images.length - 1 > Math.max(0.5, Number(segment.duration || 1)) / H3_STORYBOARD_MIN_DURATION + 1e-6) return segment;
    const target = items[targetIndex];
    const newIds = images.slice(1).map(() => `storyboard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
    const expanded = items.flatMap((item, index) => index === targetIndex
        ? [item, ...newIds.map((id) => ({ id, duration: 0, ref: undefined, referenceBindingId: undefined }))]
        : [item]);
    const splitDuration = target.duration / images.length;
    const durationById = new Map<string, number>();
    if (splitDuration >= H3_STORYBOARD_MIN_DURATION) {
        items.forEach((item) => durationById.set(item.id, item.id === shotId ? splitDuration : item.duration));
        newIds.forEach((id) => durationById.set(id, splitDuration));
    } else {
        const total = items.reduce((sum, item) => sum + item.duration, 0);
        const extra = total - expanded.length * H3_STORYBOARD_MIN_DURATION;
        expanded.forEach((item) => durationById.set(item.id, H3_STORYBOARD_MIN_DURATION + extra * (item.id === shotId || newIds.includes(item.id) ? splitDuration : item.duration) / total));
    }
    let updated: H3Segment = {
        ...segment,
        storyboardModeEnabled: true,
        storyboardShots: expanded.map((item) => ({
            id: item.id,
            duration: durationById.get(item.id)!,
            ...(item.ref?.bindingId ? { referenceBindingId: item.ref.bindingId } : {}),
        })),
    };
    for (const [index, ref] of images.entries()) updated = assignStoryboardShotRef(updated, index ? newIds[index - 1] : shotId, ref);
    return updated;
}

const PROMPT_SECTION_END = /^(?:subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music|integrated_multimodal_description|storyboard_timeline):/mi;

function removeLegacyTimelineSection(prompt: string) {
    const header = /^storyboard_timeline:[ \t]*(?:\r?\n)?/mi.exec(prompt);
    if (!header) return prompt;
    const bodyStart = header.index + header[0].length;
    const remainder = prompt.slice(bodyStart);
    const next = PROMPT_SECTION_END.exec(remainder);
    const after = prompt.slice(bodyStart + (next?.index ?? remainder.length)).replace(/^(?:\r?\n)+/, "");
    const before = prompt.slice(0, header.index).replace(/(?:\r?\n){2,}$/, "\n\n").trimEnd();
    return `${before}${before && after ? "\n\n" : ""}${after}`;
}

type PromptShot = { body: string; bindingId?: string; managed: boolean; preciseCut: boolean };

function normalizeLegacyPictureTokens(content: string, imageRefs: H3Ref[]) {
    return content.replace(/\{\{\s*ref:\s*([^{}]+?)\s*\}\}/gu, (marker, rawId: string) => {
        const id = rawId.trim();
        const ordinal = imageRefs.findIndex((ref) => ref.bindingId === id) + 1;
        return ordinal > 0 ? `<Picture ${ordinal}>` : marker;
    });
}

function promptShotsOf(content: string, storyboardIds: Set<string>, imageRefs: H3Ref[]): { opening: string; shots: PromptShot[] } {
    const markers = storyboardShotLabelMarkers(content);
    if (!markers.length) return { opening: content.trim(), shots: [] };
    const shots = markers.map((marker, index) => {
        const start = marker.index! + marker[0].length;
        const body = content.slice(start, markers[index + 1]?.index ?? content.length).trim();
        const pictureNumber = body.match(/<Picture\s+(\d+)>/iu)?.[1];
        const bindingId = pictureNumber ? imageRefs[Number(pictureNumber) - 1]?.bindingId : undefined;
        const managedBindingId = bindingId && storyboardIds.has(bindingId) ? bindingId : undefined;
        return { body, bindingId: managedBindingId, managed: Boolean(managedBindingId), preciseCut: index > 0 && /^At\s+\d{1,2}:\d{2}(?:\.\d{1,3})?\s*,?/iu.test(body) };
    });
    return { opening: content.slice(0, markers[0].index).trim(), shots };
}

function stripShotTime(body: string) {
    return body
        .replace(/^At\s+\d{1,2}:\d{2}(?:\.\d{1,3})?\s*,?\s*/iu, "")
        .replace(/^\d{1,2}:\d{2}(?:\.\d{1,3})?\s*[:：]\s*/u, "")
        .trim();
}

function canonicalStoryboardCue(bindingId: string, imageRefs: H3Ref[]) {
    const pictureNumber = imageRefs.findIndex((ref) => ref.bindingId === bindingId) + 1;
    return `Use the approved storyboard frame from <Picture ${pictureNumber}> as the target composition reference for this shot.`;
}

function formatShot(index: number, start: number | undefined, body: string) {
    const time = index > 0 && start !== undefined ? ` At ${formatStoryboardTime(start)},` : "";
    return `[Shot ${index + 1}]${time}${body ? ` ${body.trim()}` : ""}`;
}

const SHOT_TRANSITION_LEADIN = {
    continuous: "the shot continues",
    cut: "the shot hard-cuts",
    dissolve: "the shot cross-dissolves",
    fade_black: "the shot fades out to black, then fades in",
} as const;

function transitionTypeOf(value: string): keyof typeof SHOT_TRANSITION_LEADIN {
    if (/continuous|continues|uninterrupted|no cut/iu.test(value)) return "continuous";
    if (/cross[- ]dissolve|dissolve/iu.test(value)) return "dissolve";
    if (/fade/iu.test(value)) return "fade_black";
    return "cut";
}

function normalizeTransition(body: string, hasPrecedingShot: boolean) {
    let text = body.trim();
    let transitionType: keyof typeof SHOT_TRANSITION_LEADIN | undefined;
    const cue = text.match(/Use the approved .+? from <Picture\s+\d+> as (?:the visual anchor|the target composition reference) for this shot\./iu)?.[0] || "";
    if (cue) text = text.replace(cue, " ").replace(/\s+/gu, " ").trim();
    const generated = text.match(/The shot transitions to the approved .+? from <Picture\s+\d+> using a (hard cut|cross-dissolve|fade|wipe|match cut)\./iu);
    if (generated) {
        transitionType = transitionTypeOf(generated[1]);
        text = text.replace(generated[0], " ").replace(/\s+/gu, " ").trim();
    }
    const bracket = text.match(/^\[Transition:\s*([^\]]+)\]\s*/iu);
    if (bracket) {
        transitionType = transitionTypeOf(bracket[1]);
        text = text.slice(bracket[0].length);
    } else {
        const natural = [
            [/^the shot hard-cuts(?:\s+to\s+|[.,]\s*)/iu, "cut"],
            [/^the shot cross-dissolves(?:\s+to\s+|[.,]\s*)/iu, "dissolve"],
            [/^the shot fades out to black, then fades in[.,]?\s*/iu, "fade_black"],
            [/^the shot continues[.,]?\s*/iu, "continuous"],
        ] as const;
        const match = natural.find(([pattern]) => pattern.test(text));
        if (match) {
            transitionType = match[1];
            text = text.replace(match[0], "");
        } else {
            const legacy = [
                [/^(?:the camera|the shot) cuts to\s*/iu, "cut"],
                [/^the shot (?:transitions|changes|switches) to\s*/iu, "cut"],
                [/^(?:the (?:shot|image) )?cross[- ]dissolves? to\s*/iu, "dissolve"],
                [/^(?:the (?:shot|image) )?fades? (?:to|into)\s*/iu, "fade_black"],
            ] as const;
            const old = legacy.find(([pattern]) => pattern.test(text));
            if (old) {
                transitionType ||= old[1];
                text = text.replace(old[0], "");
            }
        }
    }
    // 自愈：旧版解析曾把 lead/cue 成对泄进正文，这里循环剥掉残余副本，避免每次同步继续叠加。
    for (;;) {
        const residualCue = text.match(/^Use the approved .+? from <Picture\s+\d+> as (?:the visual anchor|the target composition reference) for this shot\.\s*/iu);
        if (residualCue) {
            text = text.slice(residualCue[0].length).replace(/\s+/gu, " ").trim();
            continue;
        }
        const withoutTransition = stripDuplicateTransition(text, transitionType || "cut");
        if (withoutTransition !== text) {
            text = withoutTransition;
            continue;
        }
        break;
    }
    return [
        hasPrecedingShot ? `${SHOT_TRANSITION_LEADIN[transitionType || "cut"]}.` : "",
        cue,
        text.trim(),
    ].filter(Boolean).join(" ");
}

function syncPromptShots(
    content: string,
    segment: H3Segment,
    activeItems: ReturnType<typeof storyboardTrackItems>,
    previousContent: string,
    previousSegment: H3Segment,
) {
    const refs = refsForSubmission(segment);
    const storyboardRefs = storyboardRefsForSegment(segment);
    const storyboardIds = new Set(storyboardRefs.flatMap((ref) => ref.bindingId ? [ref.bindingId] : []));
    const parsed = promptShotsOf(content, storyboardIds, refs.filter((ref) => ref.type === "image"));
    const previousRefs = refsForSubmission(previousSegment);
    const previousStoryboardRefs = storyboardRefsForSegment(previousSegment);
    const previousStoryboardIds = new Set(previousStoryboardRefs.flatMap((ref) => ref.bindingId ? [ref.bindingId] : []));
    const previousParsed = promptShotsOf(previousContent, previousStoryboardIds, previousRefs.filter((ref) => ref.type === "image"));
    const previousItems = storyboardTrackItems(previousSegment);
    if (!activeItems.length && !previousItems.length && !parsed.shots.some((shot) => shot.managed)) return content;

    // Read the old prompt against the old reference order. A deleted storyboard image can
    // shift every later <Picture N>; parsing against the new order would attach the deleted
    // shot's text to the next surviving card.
    const previousBindingToShotId = new Map(previousItems.flatMap((item) => item.ref?.bindingId ? [[item.ref.bindingId, item.id] as const] : []));
    const previousShotIndexById = new Map<string, number>();
    const assignedPrevious = new Set<number>();
    previousParsed.shots.forEach((shot, index) => {
        const shotId = shot.bindingId ? previousBindingToShotId.get(shot.bindingId) : undefined;
        if (shotId && !previousShotIndexById.has(shotId)) {
            previousShotIndexById.set(shotId, index);
            assignedPrevious.add(index);
        }
    });
    // 老提示词常有逐镜描述但没有图片绑定；先按变更前的分镜顺序关联，增删后才能正确保留/移除。
    const unboundShots = previousParsed.shots.flatMap((shot, index) =>
        !assignedPrevious.has(index) && !shot.managed && !shot.bindingId ? [{ shot, index }] : []);
    let unboundIndex = 0;
    for (const item of previousItems) {
        if (previousShotIndexById.has(item.id)) continue;
        const shot = unboundShots[unboundIndex++];
        if (!shot) break;
        previousShotIndexById.set(item.id, shot.index);
        assignedPrevious.add(shot.index);
    }

    const tracked = activeItems.flatMap((item, index) => {
        const previousIndex = previousShotIndexById.get(item.id);
        const existing = previousIndex === undefined ? undefined : parsed.shots[previousIndex];
        let body = existing ? stripShotTime(existing.body) : "";
        if (item.ref?.bindingId) {
            const pictureIndex = refs.filter((ref) => ref.type === "image").findIndex((ref) => ref.bindingId === item.ref?.bindingId);
            const pictureTag = `<Picture ${pictureIndex + 1}>`;
            const cuePattern = new RegExp(`Use the approved .+? from ${escapeRegExp(pictureTag)} as (?:the visual anchor|the target composition reference) for this shot\\.`, "iu");
            if (!cuePattern.test(body)) body = [canonicalStoryboardCue(item.ref.bindingId, refs.filter((ref) => ref.type === "image")), body].filter(Boolean).join(" ");
        }
        body = normalizeTransition(body, index > 0);
        return [formatShot(index, existing?.preciseCut ? item.start : undefined, body)];
    });

    const remaining = parsed.shots.flatMap((shot, index) => {
        if (assignedPrevious.has(index)) return [];
        const previousShot = previousParsed.shots[index];
        if (previousShot?.managed) {
            const bindingId = previousShot.bindingId;
            if (!bindingId || !storyboardIds.has(bindingId)) return [];
            let body = stripShotTime(shot.body);
            const pictureIndex = refs.filter((ref) => ref.type === "image").findIndex((ref) => ref.bindingId === bindingId);
            const pictureTag = `<Picture ${pictureIndex + 1}>`;
            const cuePattern = new RegExp(`Use the approved .+? from ${escapeRegExp(pictureTag)} as (?:the visual anchor|the target composition reference) for this shot\\.`, "iu");
            if (!cuePattern.test(body)) body = [canonicalStoryboardCue(bindingId, refs.filter((ref) => ref.type === "image")), body].filter(Boolean).join(" ");
            return [normalizeTransition(body, index > 0)];
        }
        let body = stripShotTime(shot.body);
        body = normalizeTransition(body.replace(/\s+/gu, " ").trim(), index > 0);
        return body ? [body] : [];
    });

    const shotBodies = [...tracked, ...remaining.map((body, index) => formatShot(tracked.length + index, undefined, body))];
    return [parsed.opening, shotBodies.join("\n")].filter(Boolean).join("\n\n");
}

function escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const storyboardPromptSyncQueues = new Map<string, Promise<boolean>>();

function enqueueStoryboardPromptSync(ctx: CanvasNodeContext, segmentId: string, sync: () => Promise<boolean>) {
    const key = JSON.stringify([ctx.node.id, segmentId]);
    const pending = storyboardPromptSyncQueues.get(key) ?? Promise.resolve(true);
    const operation = pending.catch(() => false).then(sync);
    storyboardPromptSyncQueues.set(key, operation);
    const clearQueue = () => {
        if (storyboardPromptSyncQueues.get(key) === operation) storyboardPromptSyncQueues.delete(key);
    };
    void operation.then(clearQueue, clearQueue);
    return operation;
}

export function syncStoryboardPrompt(ctx: CanvasNodeContext, segment: H3Segment, previous?: H3Segment): Promise<boolean> {
    if (!segment.id) return Promise.resolve(false);
    return enqueueStoryboardPromptSync(ctx, segment.id, () => syncStoryboardPromptNow(ctx, segment, previous));
}

/** Remap prompt Picture ordinals when a formal storyboard edit changes submission order. */
export function syncStoryboardPictureOrder(ctx: CanvasNodeContext, previous: H3Segment, updated: H3Segment): Promise<boolean> {
    if (!updated.id) return Promise.resolve(false);
    return enqueueStoryboardPromptSync(ctx, updated.id, async () => {
        const previousPictures = refsForSubmission(previous).filter((ref) => ref.type === "image");
        const updatedPictures = refsForSubmission(updated).filter((ref) => ref.type === "image");
        if (previousPictures.length === updatedPictures.length
            && previousPictures.every((ref, index) => ref.bindingId === updatedPictures[index]?.bindingId)) return true;
        const target = { nodeId: ctx.node.id, segmentId: updated.id, field: "prompt" as const };
        try {
            const document = ctx.textDocument(target);
            await document.flush();
            const snapshot = document.getSnapshot();
            if (!snapshot.ready || snapshot.blocked) return false;
            const next = remapPictureTags(snapshot.text, previousPictures, updatedPictures,
                (ref) => ref.bindingId, (ref) => ref.type === "image");
            if (next === snapshot.text) return true;
            return await ctx.replaceText(target, document.getDocumentId(), snapshot.text, next);
        } catch (error) {
            console.warn("H3 分镜图片顺序同步失败", error);
            return false;
        }
    });
}

async function syncStoryboardPromptNow(ctx: CanvasNodeContext, segment: H3Segment, previous?: H3Segment): Promise<boolean> {
    if (!segment.id) return false;
    // 无 before 的调用来自自动归一化；正式稿只在显式编辑后同步。
    if (segment.productionClipProjection && !previous) return true;
    const target = { nodeId: ctx.node.id, segmentId: segment.id, field: "prompt" as const };
    const document = ctx.textDocument(target);
    try {
        await document.flush();
        const snapshot = document.getSnapshot();
        if (!snapshot.ready || snapshot.blocked) return false;
        const currentRefs = refsForSubmission(segment);
        const previousPrompt = previous ? removeLegacyTimelineSection(snapshot.text) : undefined;
        const prompt = removeLegacyTimelineSection(previous
            ? remapPictureTags(snapshot.text, refsForSubmission(previous), currentRefs, (ref) => ref.bindingId, (ref) => ref.type === "image")
            : snapshot.text);
        const enabled = supportsStoryboardTrack(segment) && isStoryboardModeEnabled(segment) && storyboardTrackItems(segment).length > 0;
        const mode = String(segment.taskMode || segment.mode || "ref2va");
        const section = (mode === "ref2va" ? "detailed_description" : "integrated_multimodal_description") as H3PromptSection;
        const sectionText = readH3PromptSection(prompt, section);
        const refs = currentRefs;
        const imageRefs = refs.filter((ref) => ref.type === "image");
        const normalizedSection = normalizeLegacyPictureTokens(sectionText, imageRefs);
        const activeItems = enabled ? storyboardTrackItems(segment) : [];
        const previousSectionText = previousPrompt ? readH3PromptSection(previousPrompt, section) : normalizedSection;
        const previousImageRefs = refsForSubmission(previous || segment).filter((ref) => ref.type === "image");
        const normalizedPreviousSection = normalizeLegacyPictureTokens(previousSectionText, previousImageRefs);
        const syncedSection = syncPromptShots(normalizedSection, segment, activeItems, normalizedPreviousSection, previous || segment);
        const next = replaceH3PromptSection(prompt, section, syncedSection, mode);
        if (next === snapshot.text) return true;
        return await ctx.replaceText(target, document.getDocumentId(), snapshot.text, next);
    } catch (error) {
        console.warn("H3 分镜时间轨提示词同步失败", error);
        return false;
    }
}

function formatStoryboardTime(value: number) {
    const totalMilliseconds = Math.round(Math.max(0, value) * 1000);
    const minutes = Math.floor(totalMilliseconds / 60000);
    const seconds = Math.floor((totalMilliseconds % 60000) / 1000);
    const milliseconds = totalMilliseconds % 1000;
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}`;
}

export type { H3Ref };

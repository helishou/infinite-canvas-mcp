import crypto from "node:crypto";
import { canonicalProduction, directorProductionSchema, productionSceneEntries, shotStoryboardKeyframe, type DirectorProduction, type ProductionEdit } from "@basketikun/canvas-agent/drama/production-contract";
import { currentCompilationArtifact, compilationHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import { defaultDirectorBoundary } from "./continuity-defaults.js";
import { inheritClipReferencePolicy } from "./clip-reference-policy.js";

export const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value : [];
function reject(code: string, path: string, message: string): never {
    throw new ProductionValidationError([{ code, path, message, severity: "error" }]);
}
export function clipShots(d: DirectorProduction, id: string) {
    const segment = rows(d.source.segments).find(s => s.id === id);
    if (!segment) reject("CLIP_NOT_FOUND", "segmentId", `Segment ${id} 不存在`);
    const shots = (segment.shot_ids || []).map((shotId: string) => rows(d.source.shots).find(s => s.id === shotId));
    if (!shots.length || shots.some((s: unknown) => !s)) reject("CLIP_SHOTS_MISSING", `segments.${id}.shot_ids`, "Clip 镜头不完整");
    return { segment, shots: shots as Record<string, any>[] };
}

export function generatedDirectorClipId(shotIds: string[]) {
    return `SEG_${crypto.createHash("sha256").update(shotIds.join("\0")).digest("hex").slice(0, 20)}`;
}
/**
 * 局部修补 Clip 分镜：只传被改的镜头，其余镜头与输入沿用当前值。
 *
 * 增删镜头会改变 Shot 集合与时长覆盖，不属于修补范围——那类改动走 edit_director_shot /
 * repartition_director_clips / 场次返修。归一化后仍交给完整替换执行既有全部校验。
 */
export function normalizeClipStoryboardPatch(d: DirectorProduction, op: Record<string, any>) {
    if (op.patch !== true) {
        if (!op.segment) reject("CLIP_SEGMENT_REQUIRED", "segment", `替换 Clip ${op.segmentId} 分镜需要完整 segment；只想改已有镜头的部分字段请传 patch: true`);
        if (!op.shotInputs) reject("CLIP_SHOT_INPUTS_REQUIRED", "shotInputs", `替换 Clip ${op.segmentId} 分镜需要完整 shotInputs；只想改已有镜头的部分字段请传 patch: true`);
        return op;
    }
    if (op.segment) reject("CLIP_PATCH_SEGMENT_CONFLICT", "segment", "patch: true 不能再传 segment：局部修补不改变镜头集合与时长范围，需要改写结构请用场次返修");
    const { segment, shots: current } = clipShots(d, String(op.segmentId));
    const rawShots = rows(op.shots);
    if (!rawShots.length) reject("CLIP_PATCH_EMPTY", "shots", "patch: true 至少需要改动一镜");
    const currentIds = new Set(current.map(shot => String(shot.id)));
    const unknown = rawShots.map(shot => String(shot?.id || "")).filter(id => !currentIds.has(id));
    if (unknown.length) reject("CLIP_SHOT_UNKNOWN", "shots", `镜头 ${unknown.join("、")} 不在 Clip ${op.segmentId} 内；增删镜头请用 edit_director_shot 或 repartition_director_clips`);
    const patchById = new Map(rawShots.map(shot => [String(shot.id), shot]));
    const merged = current.map(shot => {
        const patch = patchById.get(String(shot.id));
        const inputPatch = op.shotInputs?.[String(shot.id)];
        if (!patch && !inputPatch) return shot;
        const next: Record<string, any> = { ...shot };
        // 与 patch_director_source 一致：对象按嵌套字段合并，数组、null 与标量按提交值替换。
        for (const [key, value] of Object.entries(patch || {})) {
            const base = next[key];
            next[key] = value && typeof value === "object" && !Array.isArray(value) && base && typeof base === "object" && !Array.isArray(base)
                ? { ...base, ...value as Record<string, unknown> }
                : value;
        }
        if (next.hermesReferenceTraceMode === "unresolved") {
            if (patch && (Object.hasOwn(patch, "characters") || Object.hasOwn(patch, "subject_usages"))) delete next.hermesCharacterNames;
            if (inputPatch && Object.hasOwn(inputPatch, "assetIds")
                && canonicalProduction(inputPatch.assetIds) !== canonicalProduction(d.shotInputs[String(shot.id)]?.assetIds)) delete next.hermesPropNames;
        }
        return next;
    });
    const shotInputs = {
        ...Object.fromEntries(current.flatMap(shot => {
            const id = String(shot.id), input = d.shotInputs[id];
            return input ? [[id, input]] : [];
        })),
        ...(op.shotInputs || {}),
    };
    return { ...op, patch: false, segment, shots: merged, shotInputs };
}

export function replaceDirectorClipStoryboard(d: DirectorProduction, rawOp: { segmentId: string; segment?: Record<string, unknown>; patch?: boolean; shots: Record<string, any>[]; shotInputs?: Record<string, unknown>; keyframeBindings?: Array<{ shotId: string; assetId: string; bindingId: string; nodeId?: string; containerNodeId?: string; clearNodeId?: boolean; storageKey?: string; label?: string }>; removedStoryboardBindingIds?: string[]; allowSceneChange?: boolean; allowCrossScene?: boolean }) {
    // 局部修补（patch: true）在这里归一化成完整替换；函数体其余部分仍按全量语义校验。
    const op = normalizeClipStoryboardPatch(d, rawOp) as { segmentId: string; segment: Record<string, unknown>; patch?: boolean; shots: Record<string, any>[]; shotInputs: Record<string, unknown>; keyframeBindings?: Array<{ shotId: string; assetId: string; bindingId: string; nodeId?: string; containerNodeId?: string; clearNodeId?: boolean; storageKey?: string; label?: string }>; removedStoryboardBindingIds?: string[]; allowSceneChange?: boolean; allowCrossScene?: boolean };
    const { segment, shots: old } = clipShots(d, op.segmentId), oldIds = new Set(old.map(s => s.id));
    const v2 = (d.source.prompt_assembly as Record<string, unknown> | undefined)?.version === 2;
    if (op.segment.id !== segment.id || !v2 && (op.segment.start_frame !== segment.start_frame || op.segment.end_frame !== segment.end_frame))
        reject("CLIP_DURATION_CHANGED", `segments.${segment.id}`, "局部替换须保留 Segment 身份及起止范围");
    if (rows(d.source.segments).some(s => s.id !== segment.id && (s.shot_ids || []).some((id: string) => oldIds.has(id))))
        reject("CLIP_SHARED_SHOT", `segments.${segment.id}.shot_ids`, "镜头被其他 Clip 引用，请使用场次返修");
    const all = rows(d.source.shots), first = all.findIndex(s => s.id === old[0].id);
    if (all.slice(first, first + old.length).map(s => s.id).join() !== old.map(s => s.id).join()) reject("CLIP_SHOT_ORDER", "shots", "原镜头须连续且有序");
    const ids = new Set(op.shots.map(s => s.id)), timeline = old[0].timeline_id;
    if (ids.size !== op.shots.length || op.shots.some(s => !s.id || s.timeline_id !== timeline || all.some(other => other.id === s.id && !oldIds.has(s.id))))
        reject("CLIP_SHOT_IDENTITY", "shots", "镜头 ID、时间线或身份无效");
    if (old.some(s => s.timeline_id !== timeline)) reject("CLIP_CROSS_TIMELINE", "shots", "跨时间线须使用场次返修");
    const sourceScene = old[0].source_scene_id;
    const mappedScenes = [...new Set(productionSceneEntries(d.source).filter(scene => old.some(shot => scene.shotIds.includes(String(shot.id)))).map(scene => scene.id))];
    // allowCrossScene: 迁移/重映射场景时允许 Clip 跨场（默认仍拒绝）
    if (!op.allowCrossScene && (mappedScenes.length > 1 || sourceScene && mappedScenes.some(sceneId => sceneId !== sourceScene))) reject("CLIP_CROSS_SCENE", "shots", "Clip 镜头映射到多个场次，拒绝猜测归属");
    const mappedScene = sourceScene || mappedScenes[0];
    if (!op.allowCrossScene && old.some(s => sourceScene && s.source_scene_id !== sourceScene)) reject("CLIP_CROSS_SCENE", "shots", "跨场次须使用场次返修");
    if (v2) {
        const firstOrder = Number(old[0].story_order), totalFrames = old.reduce((sum, shot) => sum + Number(shot.duration_frames || 0), 0);
        if (!Number.isInteger(firstOrder) || old.some((shot, index) => shot.story_order !== firstOrder + index) || totalFrames <= 0) reject("CLIP_SHOT_ORDER", "shots", "Prompt v2 Clip 镜头须在同一时间线连续排序");
        const hasScenes = rows(d.source.script_scenes).length > 0;
        if (hasScenes && !mappedScene) reject("CLIP_SCENE_AMBIGUOUS", "shots", "无法唯一确认该 Clip 的场次，拒绝写回新镜头");
        let frames = 0;
        for (const [index, shot] of op.shots.entries()) {
            const prior = old.find(item => item.id === shot.id);
            // v2 不允许 start_frame/end_frame 字段（值为 undefined 才算合法；null 也拒）
            // allowSceneChange: 迁移时允许 source_scene_id 变更（默认仍拒绝）
            if (!Number.isInteger(shot.duration_frames) || shot.duration_frames <= 0 || shot.start_frame !== undefined || shot.end_frame !== undefined
                || shot.story_order !== firstOrder + index || (!op.allowSceneChange && prior?.source_scene_id && shot.source_scene_id !== prior.source_scene_id)
                || !op.allowSceneChange && !prior && mappedScene && shot.source_scene_id !== mappedScene) reject("CLIP_FRAME_WINDOW", `shots.${shot.id}`, "Prompt v2 镜头须使用正整数时长帧，并保持场次与连续顺序");
            frames += shot.duration_frames;
        }
        if (frames !== totalFrames) reject("CLIP_COVERAGE", `segments.${segment.id}.shot_ids`, "Prompt v2 分镜时长须完整覆盖当前 Clip");
    } else {
        let cursor = Number(segment.start_frame);
        for (const s of op.shots) {
            if (!Number.isInteger(s.start_frame) || !Number.isInteger(s.end_frame) || s.start_frame !== cursor || s.end_frame <= cursor) reject("CLIP_FRAME_WINDOW", `shots.${s.id}`, "镜头时间窗缺口或重叠");
            if (!op.allowSceneChange && sourceScene && s.source_scene_id !== sourceScene) reject("CLIP_CROSS_SCENE", `shots.${s.id}`, "镜头场次身份不能改变");
            cursor = s.end_frame;
        }
        if (cursor !== segment.end_frame) reject("CLIP_COVERAGE", `segments.${segment.id}.shot_ids`, "新镜头须完整覆盖当前 Clip 一次");
    }
    if ((op.segment.shot_ids as string[] || []).join() !== op.shots.map(s => s.id).join()) reject("CLIP_COVERAGE", `segments.${segment.id}.shot_ids`, "新镜头须完整覆盖当前 Clip 一次");
    // Subject Prompt v2 owns references on Shots. An untouched sibling may have
    // no legacy shotInputs row at all. Partial edits must preserve that sparsity,
    // not introduce undefined rows or require the user to bind every Shot.
    if ((!(v2 && rawOp.patch === true) && Object.keys(op.shotInputs).length !== ids.size)
        || Object.keys(op.shotInputs).some(id => !ids.has(id))) reject("CLIP_INPUTS", "shotInputs", "输入须精确覆盖替换镜头");
    const next = structuredClone(d), startOrder = old[0].story_order, lastOrder = old.at(-1)!.story_order;
    const replacements = op.shots.map((s, i) => Number.isFinite(startOrder) ? { ...s, story_order: startOrder + i } : s);
    next.source.shots = [...all.slice(0, first), ...replacements, ...all.slice(first + old.length)].map(s =>
        timeline && !ids.has(s.id) && s.timeline_id === timeline && s.story_order > lastOrder ? { ...s, story_order: s.story_order + op.shots.length - old.length } : s);
    // The production GET response overlays live Clip state, which is not authored source.
    // Older clients can echo that whole segment during a storyboard replacement.
    const { state: _readState, ...authoredSegment } = op.segment;
    next.source.segments = rows(d.source.segments).map(s => s.id === segment.id ? authoredSegment : s);
    next.shotInputs = { ...Object.fromEntries(Object.entries(d.shotInputs).filter(([id]) => !oldIds.has(id))), ...op.shotInputs } as DirectorProduction["shotInputs"];
    const assetPlans = rows(next.source.asset_plan).map(item => structuredClone(item));
    for (const binding of op.keyframeBindings || []) {
        let plan = assetPlans.find(item => String(item.asset_id || item.id || "") === binding.assetId);
        if (!plan) {
            plan = { id: binding.assetId, asset_id: binding.assetId, kind: "keyframe", name: binding.label || binding.bindingId, version: "bound", depends_on: [] };
            assetPlans.push(plan);
        }
        const previous = next.assets[binding.assetId];
        const priorShot = old.find(shot => String(shot.id) === binding.shotId);
        const priorFrame = shotStoryboardKeyframe(rows(priorShot?.keyframes));
        const priorAssetId = String(priorFrame?.assetId || priorFrame?.id || d.shotInputs[binding.shotId]?.keyframeAssetId || "");
        const priorAsset = d.assets[priorAssetId];
        // Only a newly selected image or explicitly changed selection can
        // override Skip. A timing-only rebuild may roundtrip every existing
        // binding; that must not turn a generated frame into a manual choice.
        const priorKey = priorAsset?.storageKey;
        const explicitlySelected = Boolean(binding.storageKey && (
            priorKey !== binding.storageKey
            || rawOp.patch === true && priorAssetId !== binding.assetId
            || priorAsset?.manualStoryboardSelection === true));
        const nextAsset = {
            ...previous,
            ...((binding.nodeId || binding.containerNodeId || previous?.nodeId) ? { nodeId: binding.nodeId || binding.containerNodeId || previous?.nodeId } : {}),
            ...(binding.storageKey ? { storageKey: binding.storageKey } : {}),
            canvasReferenceBindingId: binding.bindingId,
            ...(explicitlySelected ? { manualStoryboardSelection: true } : {}),
            version: previous?.version || String(plan.version || "bound"),
            status: binding.storageKey ? "generated" : previous?.status || "planned",
        } as DirectorProduction["assets"][string];
        if (binding.clearNodeId) delete nextAsset.nodeId;
        // H3 Clip references are already canonical archived media. They are not
        // images owned by the H3 node itself, so a legacy containerNodeId must
        // not survive as a fabricated source for Subject Prompt v2 keyframes.
        if (String(binding.assetId).startsWith("storyboard:") && !binding.nodeId && !binding.containerNodeId) delete nextAsset.nodeId;
        next.assets[binding.assetId] = nextAsset;
    }
    const subjectAssembly = d.source.version === 2
        && (d.source.prompt_assembly as Record<string, unknown> | undefined)?.version === 2
        && (d.source.ledger as Record<string, unknown> | undefined)?.contract_version === 2;
    if (op.keyframeBindings?.length && !subjectAssembly) next.source.asset_plan = assetPlans;
    const liveKeyframeIds = new Set([
        ...Object.values(next.shotInputs).filter(input => input.keyframePolicy !== "none" && input.keyframeAssetId).map(input => input.keyframeAssetId!),
        ...rows(next.source.shots).flatMap(shot => rows(shot.keyframes).filter(frame => frame.requiredForSubmission && frame.anchor !== "composition").map(frame => String(frame.assetId || frame.id))),
    ]);
    const storyboardAssetIds = new Set([
        ...assetPlans.map(item => String(item.id || item.asset_id || "")),
        ...Object.keys(next.assets),
    ].filter(id => id.startsWith("storyboard:")));
    const obsoleteStoryboardIds = [...storyboardAssetIds].filter(id => !liveKeyframeIds.has(id));
    if (obsoleteStoryboardIds.length) {
        const obsolete = new Set(obsoleteStoryboardIds);
        next.source.asset_plan = assetPlans.filter(item => !obsolete.has(String(item.id || item.asset_id || "")));
        for (const id of obsolete) delete next.assets[id];
    }
    next.sourceHash = compilationHash(next.source);
    next.artifacts = next.artifacts.map(a => currentCompilationArtifact(next, a) ? a : { ...a, status: "stale" });
    next.executionAuthorized = false;
    Object.assign(d, directorProductionSchema.parse(next));
}

/** Atomically replace an authored v2 Clip partition. Clip prompt fields never enter source. */
export function repartitionDirectorClips(d: DirectorProduction, op: { shotIds: string[]; segments: Record<string, any>[] }) {
    const allShots = rows(d.source.shots), allSegments = rows(d.source.segments);
    const selected = new Set(op.shotIds);
    if (selected.size !== op.shotIds.length) reject("CLIP_PARTITION_DUPLICATE_SHOT", "shotIds", "分组范围不能重复 Shot");
    const ordered = allShots.filter(shot => selected.has(String(shot.id)));
    if (ordered.length !== op.shotIds.length || ordered.some((shot, index) => String(shot.id) !== op.shotIds[index])) reject("CLIP_PARTITION_ORDER", "shotIds", "分组范围必须按正式 Shot 顺序连续提交");
    const first = allShots.findIndex(shot => selected.has(String(shot.id)));
    if (allShots.slice(first, first + ordered.length).some((shot, index) => String(shot.id) !== op.shotIds[index])) reject("CLIP_PARTITION_GAP", "shotIds", "分组范围不能跳过中间 Shot");
    const oldGroups = allSegments.filter(segment => (segment.shot_ids || []).some((id: string) => selected.has(id)));
    if (!oldGroups.length || oldGroups.some(segment => (segment.shot_ids || []).some((id: string) => !selected.has(id)))) reject("CLIP_PARTITION_SCOPE", "shotIds", "所选范围须完整覆盖受影响的旧 Clip");
    const oldIds = new Set(oldGroups.map(segment => String(segment.id)));
    const changedPartition = canonicalProduction(oldGroups.map(group => group.shot_ids || []))
        !== canonicalProduction(op.segments.map(group => group.shot_ids || []));
    if (changedPartition && oldGroups.some(segment => segment.locked))
        reject("CLIP_LOCKED", "segments", "请先解锁需要调整边界的 Clip");
    // Shifting one divider preserves each side's authored settings, but not its coverage identity.
    const shift = oldGroups.length === 2 && op.segments.length === 2
        && oldGroups[0].shot_ids.length !== op.segments[0].shot_ids?.length
        && oldGroups.every((group, index) => group.shot_ids.some((id: string) => op.segments[index].shot_ids?.includes(id)));
    if (shift) {
        const scenes = productionSceneEntries(d.source).filter(scene => scene.shotIds.some(id => selected.has(id)));
        if (scenes.length > 1) reject("CLIP_PARTITION_SCENE", "shotIds", "请在同一叙事场次内调整 Clip 边界");
    }
    const totalFrames = op.shotIds.reduce((sum, shotId) => sum + Number(allShots.find(shot => shot.id === shotId)!.duration_frames), 0);
    if (op.segments.reduce((sum, segment) => sum + (Array.isArray(segment.shot_ids) ? segment.shot_ids.length : 0), 0) !== op.shotIds.length) reject("CLIP_PARTITION_COVERAGE", "segments", "新分组必须完整覆盖所选 Shots");
    const createdIds = new Set<string>();
    const groups: Record<string, any>[] = [];
    let cursor = 0;
    for (const [index, raw] of op.segments.entries()) {
        const ids = Array.isArray(raw.shot_ids) ? raw.shot_ids.map(String) : [];
        if (!ids.length || ids.some((id, offset) => id !== op.shotIds[cursor + offset])) reject("CLIP_PARTITION_ORDER", `segments.${index}.shot_ids`, "新分组必须按源 Shot 顺序连续排列");
        cursor += ids.length;
        const matchingOld = oldGroups.find(segment => canonicalProduction(segment.shot_ids || []) === canonicalProduction(ids));
        const generatedId = generatedDirectorClipId(ids);
        let id = String(raw.id || matchingOld?.id || generatedId);
        // Callers may carry forward the old Clip ID when a group changes. Keep
        // the operation usable by minting a deterministic identity for the new
        // coverage instead of rejecting an otherwise valid repartition.
        if (oldIds.has(id) && !matchingOld) {
            id = generatedId;
            let suffix = 1;
            while (oldIds.has(id) || allSegments.some(segment => segment.id === id && !oldIds.has(id))) id = `${generatedId}_${suffix++}`;
        }
        if (createdIds.has(id) || allSegments.some(segment => segment.id === id && !oldIds.has(id))) reject("CLIP_ID_CONFLICT", `segments.${index}.id`, `新 Clip ID 已被使用：${id}`);
        createdIds.add(id);
        const profileSources = oldGroups.filter(segment => (segment.shot_ids || []).some((shotId: string) => ids.includes(shotId)));
        const priorProfiles = profileSources.map(segment => ({ mode: segment.mode, mode_lock: segment.mode_lock, styleTemplateId: segment.styleTemplateId }));
        const sameProfile = priorProfiles.length > 0 && priorProfiles.every(profile => canonicalProduction(profile) === canonicalProduction(priorProfiles[0]));
        const selectedProfileSourceId = String(raw.executionProfileSourceId || "");
        if (selectedProfileSourceId && !profileSources.some(segment => String(segment.id) === selectedProfileSourceId))
            reject("CLIP_PARTITION_CHANGED", "segments", "Clip 分组已变化，请按最新镜头重新调整");
        const selectedProfile = sameProfile ? (shift ? oldGroups[index] : profileSources[0]) : profileSources.find(segment => String(segment.id) === selectedProfileSourceId);
        if (!sameProfile && !selectedProfile) reject("CLIP_EXECUTION_PROFILE_CONFLICT", `segments.${index}.executionProfileSourceId`, "组合了不同执行配置的旧 Clip；必须明确选择一个完整的旧 Clip 配置");
        const sourceFields = Object.fromEntries(Object.entries(raw).filter(([key]) => !["references", "subjects", "definition", "retention", "duration", "duration_frames", "start_frame", "end_frame", "summary", "overall_soundscape", "non_diegetic_music", "executionProfileSourceId", "referenceOverrides"].includes(key)));
        const inheritedProfile = selectedProfile || {};
        const profileFields = Object.fromEntries(["mode", "mode_lock", "mode_selection_reason", "styleTemplateId"].flatMap(key =>
            Object.hasOwn(raw, key) ? [[key, raw[key]]] : Object.hasOwn(inheritedProfile, key) ? [[key, inheritedProfile[key]]] : []));
        const base = shift ? structuredClone(oldGroups[index]) : matchingOld && sameProfile ? structuredClone(matchingOld) : {};
        if (shift || !matchingOld) {
            // Audio attachments follow their Shots, not the receiving side.
            const audio = new Map<string, Record<string, any>>();
            for (const binding of oldGroups.flatMap(group => rows(group.audio_bindings))) {
                const shotIds = binding.shotIds.filter((shotId: string) => ids.includes(shotId));
                if (!shotIds.length) continue;
                const prior = audio.get(binding.id);
                // A previously split attachment can be reunited on the reverse drag.
                if (prior && canonicalProduction({ ...prior, shotIds: [] }) !== canonicalProduction({ ...binding, shotIds: [] }))
                    reject("CLIP_AUDIO_CONFLICT", "segments", "移入的镜头与目标 Clip 存在同名音频绑定，请先核对");
                audio.set(binding.id, { ...binding, shotIds: [...(prior?.shotIds ?? []), ...shotIds] });
            }
            if (audio.size || base.audio_bindings) base.audio_bindings = [...audio.values()];
        }
        const inheritedReferences = !matchingOld ? inheritClipReferencePolicy(d,
            shift ? [oldGroups[index]] : profileSources, { id, shotIds: ids },
            reason => reject("CLIP_REFERENCE_POLICY_CONFLICT", "segments." + index + ".referenceOverrides",
                reason + "，请先在参考图管理中统一对应选项再调整 Clip"), shift) : undefined;
        groups.push({ ...base, ...sourceFields, id, shot_ids: ids, ...profileFields,
            ...(inheritedReferences ? { referenceOverrides: inheritedReferences } : {}) });
    }
    if (cursor !== op.shotIds.length) reject("CLIP_PARTITION_COVERAGE", "segments", "新分组没有覆盖到所选范围末端");
    const fps = Number(d.source.fps_num || 24) / Number(d.source.fps_den || 1);
    for (const [index, group] of groups.entries()) {
        const duration = group.shot_ids.reduce((sum: number, shotId: string) => sum + Number(allShots.find(shot => String(shot.id) === shotId)?.duration_frames || 0), 0) / fps;
        if (!Number.isFinite(duration) || duration < 4 || duration > 15) {
            reject("CLIP_DURATION_OUT_OF_RANGE", `segments.${index}.shot_ids`, `Clip ${group.id} 时长 ${duration.toFixed(2)} 秒，必须在 4–15 秒范围内`);
        }
    }
    const firstSegment = Math.min(...oldGroups.map(segment => allSegments.findIndex(candidate => candidate.id === segment.id)));
    const replacement = [...allSegments.slice(0, firstSegment), ...groups, ...allSegments.slice(firstSegment).filter(segment => !oldIds.has(String(segment.id)))];
    const renamed = new Map(shift ? oldGroups.map((old, index) => [String(old.id), String(groups[index].id)] as const) : []);
    const oldEdges = new Map(d.boundaries.map(edge => {
        const from = renamed.get(edge.from) || edge.from, to = renamed.get(edge.to) || edge.to;
        return [`${from}\0${to}`, { ...edge, from, to }];
    }));
    // Split/merge may replace a Clip ID without moving its exterior shot seam.
    const shotSeam = (left: typeof allSegments[number], right: typeof allSegments[number]) => {
        const last = left.shot_ids.at(-1), first = right.shot_ids[0];
        return last && first ? JSON.stringify([last, first]) : undefined;
    };
    const previousBySeam = new Map<string, typeof d.boundaries[number]>();
    const boundaryByIds = new Map(d.boundaries.map(edge => [`${edge.from}\0${edge.to}`, edge]));
    for (const [index, left] of allSegments.slice(0, -1).entries()) {
        const right = allSegments[index + 1], seam = shotSeam(left, right);
        const edge = boundaryByIds.get(`${left.id}\0${right.id}`);
        if (seam && edge) previousBySeam.set(seam, edge);
    }
    const newBoundaries = replacement.slice(0, -1).map((segment, index) => {
        const right = replacement[index + 1];
        const from = String(segment.id), to = String(right.id), seam = shotSeam(segment, right);
        const bySeam = seam ? previousBySeam.get(seam) : undefined;
        const old = bySeam ? { ...bySeam, from, to } : oldEdges.get(`${from}\0${to}`);
        return old || defaultDirectorBoundary(d, from, to, { destination: replacement[index + 1] });
    });
    const next = structuredClone(d);
    next.source.segments = replacement;
    const final = next.workflow.finalResource as Record<string, unknown> | undefined;
    if (final?.storageKey && changedPartition) next.workflow.finalResource = { ...final, stale: true };
    next.boundaries = newBoundaries;
    next.sourceHash = compilationHash(next.source);
    next.artifacts = next.artifacts.map(artifact => oldIds.has(artifact.targetId) ? { ...artifact, status: "stale" } : artifact);
    next.executionAuthorized = false;
    Object.assign(d, directorProductionSchema.parse(next));
    return { previousIds: [...oldIds], currentIds: groups.map(segment => String(segment.id)), totalFrames, renamed };
}

/** Check the completed batch so continuity patches can repair deleted-shot references. */
export function assertClipEdit(before: DirectorProduction, after: DirectorProduction, input: ProductionEdit, segmentId: string) {
    const left = clipShots(before, segmentId), right = clipShots(after, segmentId);
    const allowed = new Set([...left.shots, ...right.shots].map(s => s.id));
    for (const op of input.ops) {
        const valid = op.type === "replace_director_clip_storyboard" && op.segmentId === segmentId
            || op.type === "patch_director_source" && (op.entity === "shot" && allowed.has(op.id) || op.entity === "segment" && op.id === segmentId)
            || op.type === "edit_director_continuity";
        if (!valid) reject("CLIP_EDIT_SCOPE", "request.ops", "自动刷新仅接受当前 Clip 的镜头、Segment 和关联连续性修改");
    }
    if (left.segment.start_frame !== right.segment.start_frame || left.segment.end_frame !== right.segment.end_frame) reject("CLIP_DURATION_CHANGED", `segments.${segmentId}`, "自动刷新不能改变 Clip 起止帧");
    const stripOrder = (s: Record<string, any>) => { const { story_order: _, ...rest } = s; return rest; };
    if (canonicalProduction(rows(before.source.shots).filter(s => !allowed.has(s.id)).map(stripOrder)) !== canonicalProduction(rows(after.source.shots).filter(s => !allowed.has(s.id)).map(stripOrder))) reject("CLIP_EDIT_SCOPE", "shots", "修改越过当前 Clip");
    for (const field of ["events", "requirements", "coverage", "facts", "initial", "timelines"]) {
        const local = (r: Record<string, any>) => allowed.has(r.shot_id) || (r.shot_ids || []).length > 0 && r.shot_ids.every((id: string) => allowed.has(id));
        const a = rows((before.source.ledger as any)?.[field]), b = rows((after.source.ledger as any)?.[field]);
        if (canonicalProduction(a.filter(r => !local(r))) !== canonicalProduction(b.filter(r => !local(r)))) reject("CLIP_CONTINUITY_SCOPE", `ledger.${field}`, "连续性修改越过本段；请使用场次返修");
    }
    const validIds = new Set(rows(after.source.shots).map(s => s.id)), deleted = new Set(left.shots.filter(s => !validIds.has(s.id)).map(s => s.id));
    const visit = (value: unknown, path: string) => {
        if (Array.isArray(value)) value.forEach((v, i) => visit(v, `${path}.${i}`));
        else if (value && typeof value === "object") for (const [key, v] of Object.entries(value)) {
            if ((key === "shot_id" && deleted.has(v) || key === "shot_ids" && Array.isArray(v) && v.some(id => deleted.has(id)))) reject("CLIP_DANGLING_SHOT", `${path}.${key}`, "同批修复删除镜头的引用");
            visit(v, `${path}.${key}`);
        }
    };
    visit(after.source, "source");
}

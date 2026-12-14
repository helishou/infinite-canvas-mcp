import { type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";

import { directorHash, projectDirector } from "../director.js";
import { type EditContext, type Op, record, refreshSource } from "./contract.js";

/** Compatibility commands edit the workbench projection or its canonical source when present. */
function requireShot(draft: EpisodeProductionData, id: string) {
    const value = draft.shots.find(item => item.id === id);
    if (!value) throw new Error(`镜头不存在：${id}`);
    return value;
}

function reorder<T extends { id: string }>(items: T[], ids: string[]) {
    if (ids.length !== items.length || new Set(ids).size !== ids.length || ids.some((id) => !items.some((item) => item.id === id))) throw new Error("排序列表必须恰好包含当前全部 ID");
    return ids.map((id) => items.find((item) => item.id === id)!);
}
function orderShotsByScene(draft: EpisodeProductionData) {
    return draft.scenes.flatMap((scene) => draft.shots.filter((shot) => shot.sceneId === scene.id));
}

export function upsertScene(draft: EpisodeProductionData, op: Op<"upsert_scene">, ctx: Pick<EditContext, "assertPlanningTopic">) {
    const index = draft.scenes.findIndex((item) => item.id === op.scene.id);
    if (index < 0) ctx.assertPlanningTopic("排场次与分镜");
    if (index < 0) draft.scenes.push(op.scene); else draft.scenes[index] = op.scene;
}

export function deleteScene(draft: EpisodeProductionData, op: Op<"delete_scene">) {
    if (draft.shots.some((item) => item.sceneId === op.id)) throw new Error("场次仍有镜头，请先处理镜头");
    draft.scenes = draft.scenes.filter((item) => item.id !== op.id);
}

export function reorderScenes(draft: EpisodeProductionData, op: Op<"reorder_scenes">) {
    draft.scenes = reorder(draft.scenes, op.ids);
    draft.shots = orderShotsByScene(draft);
}

export function editScriptBlocks(
    draft: EpisodeProductionData,
    op: Op<"upsert_script_block" | "delete_script_block" | "reorder_script_blocks">,
) {
    const scene = draft.scenes.find((item) => item.id === op.sceneId);
    if (!scene) throw new Error("剧本块所属场次不存在");
    if (op.type === "upsert_script_block") {
        const index = scene.blocks.findIndex((item) => item.id === op.block.id);
        if (index >= 0) scene.blocks[index] = op.block;
        else if (op.beforeBlockId) {
            const before = scene.blocks.findIndex((item) => item.id === op.beforeBlockId);
            if (before < 0) throw new Error("插入位置的剧本块不存在");
            scene.blocks.splice(before, 0, op.block);
        } else scene.blocks.push(op.block);
    } else if (op.type === "delete_script_block") scene.blocks = scene.blocks.filter((item) => item.id !== op.id);
    else scene.blocks = reorder(scene.blocks, op.ids);
}

export function upsertShot(draft: EpisodeProductionData, op: Op<"upsert_shot">, ctx: Pick<EditContext, "assertPlanningTopic">) {
    if (!draft.scenes.some((item) => item.id === op.shot.sceneId)) throw new Error("镜头所属场次不存在");
    const index = draft.shots.findIndex((item) => item.id === op.shot.id);
    if (index < 0) ctx.assertPlanningTopic("排场次与分镜");
    if (index < 0) draft.shots.push(op.shot); else draft.shots[index] = op.shot;
    draft.shots = orderShotsByScene(draft);
}

export function deleteShot(draft: EpisodeProductionData, op: Op<"delete_shot">) {
    const owningGroups = draft.clipGroups.filter(group => group.shotIds.includes(op.id));
    if (owningGroups.some(group => group.shotIds.length <= 1)) throw new Error("SHOT_LAST_IN_CLIP: 不能单独删除 Clip 的最后一个镜头；请删除整个 Clip");
    if (draft.director) {
        // Acheng 制作稿以 director.source 为唯一真值；draft.shots/clipGroups 是投影，直接改会在重投影与落库时被重写。
        const source = draft.director.source;
        const segments = Array.isArray(source.segments) ? source.segments.map(record) : [];
        const owningSegments = segments.filter(seg => Array.isArray(seg.shot_ids) && seg.shot_ids.some((sid: unknown) => String(sid) === op.id));
        if (owningSegments.some(seg => (seg.shot_ids as unknown[]).length <= 1)) throw new Error("SHOT_LAST_IN_CLIP: 不能单独删除 Clip 的最后一个镜头；请删除整个 Clip");
        const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
        if (!shots.some(item => String(item.id) === op.id)) throw new Error(`镜头不存在：${op.id}`);
        source.shots = shots.filter(item => String(item.id) !== op.id);
        for (const seg of owningSegments) seg.shot_ids = (seg.shot_ids as unknown[]).filter(sid => String(sid) !== op.id);
        delete draft.keyframes[op.id]; delete draft.keyframeReviews[op.id];
        refreshSource(draft.director);
        projectDirector(draft);
    } else {
        draft.shots = draft.shots.filter((item) => item.id !== op.id);
        delete draft.keyframes[op.id]; delete draft.keyframeReviews[op.id];
        draft.clipGroups = draft.clipGroups.map((group) => ({ ...group, shotIds: group.shotIds.filter((id) => id !== op.id) }));
    }
}

export function insertShot(draft: EpisodeProductionData, op: Op<"insert_shot">) {
    if (draft.director) {
        // 复制目标 Shot 作为模板，在 source.shots 中前/后插入：新唯一 ID、沿用 scene_id/timeline、清空关键帧与对白/媒体引用、
        // 并入同一个 Clip（segment.shot_ids）。sourceHash 更新后由 projectDirector 重建 shots/clipGroups 并让编译产物过期。
        const source = draft.director.source;
        const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
        const index = shots.findIndex(item => String(item.id) === op.id);
        if (index < 0) throw new Error(`镜头不存在：${op.id}`);
        const segments = Array.isArray(source.segments) ? source.segments.map(record) : [];
        const taken = new Set<string>([...shots.map(item => String(item.id)), ...segments.map(seg => String(seg.id))]);
        let newId = `${op.id}-copy`;
        for (let suffix = 2; taken.has(newId); suffix++) newId = `${op.id}-copy-${suffix}`;
        const inserted = structuredClone(shots[index]) as Record<string, any>;
        inserted.id = newId;
        inserted.keyframes = [];
        inserted.reference_requirements = [];
        inserted.utterance_refs = [];
        inserted.audio = {};
        delete inserted.performance;
        inserted.outcome_events = [];
        // story_order 在同一 timeline 内必须唯一：插入位占用目标序号，后续同时间线镜头整体后移一位。
        const timelineId = String(inserted.timeline_id ?? "");
        const targetOrder = Number(shots[index].story_order);
        if (Number.isInteger(targetOrder) && targetOrder >= 0) {
            const insertedOrder = op.position === "before" ? targetOrder : targetOrder + 1;
            for (const other of shots) {
                if (String(other.timeline_id ?? "") !== timelineId) continue;
                const order = Number(other.story_order);
                if (Number.isInteger(order) && order >= insertedOrder) other.story_order = order + 1;
            }
            inserted.story_order = insertedOrder;
        } else {
            let max = -1;
            for (const other of shots) {
                if (String(other.timeline_id ?? "") !== timelineId) continue;
                const order = Number(other.story_order);
                if (Number.isInteger(order) && order > max) max = order;
            }
            inserted.story_order = max + 1;
        }
        shots.splice(op.position === "before" ? index : index + 1, 0, inserted);
        source.shots = shots;
        for (const seg of segments) {
            if (!Array.isArray(seg.shot_ids)) continue;
            const pos = seg.shot_ids.findIndex((sid: unknown) => String(sid) === op.id);
            if (pos < 0) continue;
            const ids = seg.shot_ids.map((sid: unknown) => String(sid));
            ids.splice(op.position === "before" ? pos : pos + 1, 0, newId);
            seg.shot_ids = ids;
        }
        refreshSource(draft.director);
        projectDirector(draft);
    } else {
        // 兼容无 Acheng 制作稿的旧制作稿：直接操作投影镜头与 clipGroups，再用 orderShotsByScene 归位。
        const target = requireShot(draft, op.id);
        const index = draft.shots.findIndex(item => item.id === op.id);
        const taken = new Set(draft.shots.map(item => item.id));
        let newId = `${op.id}-copy`;
        for (let suffix = 2; taken.has(newId); suffix++) newId = `${op.id}-copy-${suffix}`;
        draft.shots.splice(op.position === "before" ? index : index + 1, 0, { ...target, id: newId });
        draft.clipGroups = draft.clipGroups.map((group) => {
            if (!group.shotIds.includes(op.id)) return group;
            const pos = group.shotIds.indexOf(op.id);
            const ids = [...group.shotIds];
            ids.splice(op.position === "before" ? pos : pos + 1, 0, newId);
            return { ...group, shotIds: ids };
        });
        draft.shots = orderShotsByScene(draft);
    }
}

export function reorderShots(draft: EpisodeProductionData, op: Op<"reorder_shots">) {
    const selected = draft.shots.filter((item) => item.sceneId === op.sceneId);
    const reordered = reorder(selected, op.ids);
    let cursor = 0;
    draft.shots = draft.shots.map((item) => item.sceneId === op.sceneId ? reordered[cursor++] : item);
    draft.shots = orderShotsByScene(draft);
}

export function setKeyframe(
    draft: EpisodeProductionData,
    op: Op<"set_keyframe">,
    ctx: Pick<EditContext, "canvasNode" | "sourceVersion">,
) {
    requireShot(draft, op.shotId);
    if (!op.nodeId) { delete draft.keyframes[op.shotId]; delete draft.keyframeReviews[op.shotId]; }
    else {
        const node = ctx.canvasNode(op.nodeId);
        const metadata = record(node.metadata);
        if (node.type !== "image" && !(node.type === "config" && metadata.generationMode === "image")) throw new Error("关键帧必须引用图片或智能图片节点");
        const images = Array.isArray(metadata.images) ? metadata.images.map(record) : [];
        const active = images.find((item) => item.id === metadata.primaryImageId) || images.find((item) => item.storageKey);
        draft.keyframes[op.shotId] = { nodeId: op.nodeId, storageKey: String(active?.storageKey || metadata.storageKey || ""), sourceVersion: ctx.sourceVersion };
    }
}

export function setClipGroup(draft: EpisodeProductionData, op: Op<"set_clip_group">, ctx: Pick<EditContext, "canvasNode">) {
    for (const id of op.group.shotIds) requireShot(draft, id);
    const indices = op.group.shotIds.map((id) => draft.shots.findIndex((item) => item.id === id));
    if (indices.some((index, i) => i && index !== indices[i - 1] + 1)) throw new Error("合并 Clip 只能选择相邻镜头");
    if (op.group.nodeId && op.group.segmentId) {
        const node = ctx.canvasNode(op.group.nodeId);
        const segments = Array.isArray(record(node.metadata).segments) ? record(node.metadata).segments as Array<Record<string, unknown>> : [];
        if (!isH3NodeType(node.type) || !segments.some((item) => item.id === op.group.segmentId)) throw new Error("H3 Clip 绑定不存在");
    }
    const index = draft.clipGroups.findIndex((item) => item.id === op.group.id);
    if (index < 0) draft.clipGroups.push(op.group); else draft.clipGroups[index] = op.group;
}

export function deleteClipGroup(draft: EpisodeProductionData, op: Op<"delete_clip_group">) {
    const group = draft.clipGroups.find(item => item.id === op.id);
    if (!group) throw new Error(`Clip ${op.id} 不存在`);
    const shotIds = new Set(group.shotIds);
    draft.clipGroups = draft.clipGroups.filter((item) => item.id !== op.id);
    draft.shots = draft.shots.filter(item => !shotIds.has(item.id));
    for (const shotId of shotIds) { delete draft.keyframes[shotId]; delete draft.keyframeReviews[shotId]; }
}

export function setSettings(draft: EpisodeProductionData, op: Op<"set_settings">) {
    draft.settings = { ...draft.settings, ...op.patch };
    if (draft.director && Object.hasOwn(op.patch, "backgroundMusicEnabled")) {
        draft.director.source.background_music_enabled = draft.settings.backgroundMusicEnabled === true;
        draft.director.sourceHash = directorHash(draft.director.source);
        projectDirector(draft);
    }
    if (draft.director && Object.hasOwn(op.patch, "storyboardImageMode")) projectDirector(draft);
}

export function reviewKeyframe(draft: EpisodeProductionData, op: Op<"review_keyframe">, ctx: Pick<EditContext, "sourceVersion">) {
    if (!draft.keyframes[op.shotId]?.storageKey) throw new Error("关键帧没有可访问媒体");
    draft.keyframeReviews[op.shotId] = { verdict: op.verdict, evidence: op.evidence, sourceVersion: ctx.sourceVersion };
}

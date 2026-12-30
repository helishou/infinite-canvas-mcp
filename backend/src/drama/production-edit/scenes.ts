export { setSegmentSceneReference } from "./scene-reference.js";
import { rows as clipRows } from "../clip-storyboard.js";
import crypto from "node:crypto";

import { canonicalProduction, productionSceneEntries, productionScriptGroups, isSubjectPromptAssembly, resolveSubjectPictureBindingIds, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";

import { directorHash, projectDirector } from "../director.js";
import { type Op, record, invalidateStructure } from "./contract.js";

export function setSceneEnvironment(draft: EpisodeProductionData, op: Op<"set_director_scene_environment">) {
    const director = draft.director;
    if (!director) throw new Error("缺少导演源稿");
    const source = director.source;
    const group = productionScriptGroups(clipRows(source.script_scenes)).find(item => item.key === op.sceneId);
    if (!group) throw new Error(`剧本场次不存在：${op.sceneId}`);
    if (!clipRows(source.scene_registry).some(item => String(item.id || "") === op.environmentId)) throw new Error(`场景环境不存在：${op.environmentId}`);
    const entry = productionSceneEntries(source).find(item => item.id === op.sceneId);
    if (!entry) throw new Error(`剧本场次无法解析：${op.sceneId}`);
    const affected = new Set(entry.shotIds);
    const shots = clipRows(source.shots);
    const segments = clipRows(source.segments);
    for (const segment of segments) {
        const members = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String);
        const resultingEnvironments = new Set(members.map(shotId => affected.has(shotId)
            ? op.environmentId
            : String(shots.find(shot => String(shot.id || "") === shotId)?.scene_id || "")));
        if (resultingEnvironments.size > 1) throw new Error(`场景变更会让 Clip ${String(segment.id || "")} 跨场景；请先调整 Clip 边界`);
    }
    const occurrenceIds = new Set(group.blocks.map(block => String(block.id || "")).filter(Boolean));
    source.script_scenes = clipRows(source.script_scenes).map(block => occurrenceIds.has(String(block.id || "")) ? { ...block, scene_id: op.environmentId } : block);
    source.shots = shots.map(shot => affected.has(String(shot.id || "")) ? { ...shot, scene_id: op.environmentId } : shot);
    director.sourceHash = directorHash(source);
    director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    director.executionAuthorized = false;
    projectDirector(draft);
}

export function splitScene(draft: EpisodeProductionData, op: Op<"split_director_scene">) {
    const director = draft.director;
    if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次拆分仅支持 Subject Prompt Assembly v2 正式源稿");
    const source = director.source as Record<string, any>;
    const scriptScenes = clipRows(source.script_scenes);
    const groups = productionScriptGroups(scriptScenes);
    const group = groups.find(item => item.key === op.sourceSceneId);
    if (!group) throw new Error(`原场次不存在：${op.sourceSceneId}`);
    if (group.blocks.length !== 1) throw new Error("当前专用拆分工具要求原场次对应单条正式剧本记录；多块场次请先按块拆分后再迁镜头");
    if (scriptScenes.some(row => String(row.id || "") === String(op.newScene.id))) throw new Error(`新场次 ID 已存在：${op.newScene.id}`);
    const environment = clipRows(source.scene_registry).find(row => String(row.id || "") === String(op.newScene.scene_id));
    if (!environment) throw new Error(`新场景环境未登记：${op.newScene.scene_id}`);
    const subjects = clipRows(source.subject_registry);
    const environmentSubject = subjects.find(row => String(row.id || "") === op.environmentSubjectId);
    if (!environmentSubject || environmentSubject.kind !== "scene" || environmentSubject.entityRef?.kind !== "scene"
        || String(environmentSubject.entityRef?.id || "") !== String(op.newScene.scene_id)) {
        throw new Error("环境 Subject 必须是新场景环境对应的已登记场景 Subject");
    }
    const binding = clipRows(environmentSubject.pictureBindings).find(row => String(row.id || "") === op.environmentPictureBindingId);
    if (!binding || !(Array.isArray(binding.provides) ? binding.provides : []).map(String).includes("environment")) throw new Error("指定图片绑定不属于新环境 Subject 或未提供 environment 用途");

    const originalRow = group.blocks[0];
    const entry = productionSceneEntries(source).find(item => item.id === op.sourceSceneId);
    if (!entry) throw new Error("原场次无法解析对应镜头");
    const allShots = clipRows(source.shots);
    const existingShotIds = new Set(allShots.map(shot => String(shot.id || "")));
    const movedIds = new Set(op.shotIds.map(String));
    if (movedIds.size !== op.shotIds.length) throw new Error("shotIds 包含重复镜头");
    if (op.shotIds.some((id: string) => !existingShotIds.has(id) || !entry.shotIds.includes(id))) throw new Error("所有待迁镜头必须属于原场次且存在于正式源稿");
    const incomingBlocks = Array.isArray(op.newScene.blocks) ? op.newScene.blocks : [];
    const incomingBlockIds = incomingBlocks.length ? incomingBlocks.map((block: Record<string, any>) => String(block.id || "")) : [String(op.newScene.id)];
    if (incomingBlockIds.some((id: string) => !id) || new Set(incomingBlockIds).size !== incomingBlockIds.length) throw new Error("新场次正文块必须提供互不重复的稳定 ID");
    const existingBlockIds = new Set(scriptScenes.flatMap(row => Array.isArray(row.blocks) ? row.blocks.map((block: Record<string, any>) => String(block.id || "")) : [String(row.id || "")]).filter(Boolean));
    if (incomingBlockIds.some((id: string) => existingBlockIds.has(id))) throw new Error("新场次正文块 ID 必须与现有正文块不同");
    const entryOrder = entry.shotIds;
    const selectedPositions = op.shotIds.map((id: string) => entryOrder.indexOf(id)).sort((a: number, b: number) => a - b);
    if (selectedPositions.some((position: number, index: number) => index > 0 && position !== selectedPositions[index - 1] + 1)) throw new Error("待迁镜头必须是原场次中的一个连续镜头段");
    const occurrenceBeatIds = (row: Record<string, any>) => [...new Set([
        ...(Array.isArray(row.beat_ids) ? row.beat_ids.map(String) : []),
        ...(Array.isArray(row.blocks) ? row.blocks.flatMap((block: Record<string, any>) => Array.isArray(block.beat_ids) ? block.beat_ids.map(String) : []) : []),
    ])];
    const originalBeatIds = occurrenceBeatIds(originalRow);
    const movedBeatIds = occurrenceBeatIds(op.newScene);
    const retainedBeatIds = occurrenceBeatIds({ ...originalRow, ...op.sourceScenePatch });
    if (originalBeatIds.length) {
        const combined = [...retainedBeatIds, ...movedBeatIds];
        if (new Set(combined).size !== combined.length || combined.length !== originalBeatIds.length || originalBeatIds.some((id: string) => !combined.includes(id))) {
            throw new Error("原场次节拍必须无重复、无遗漏地拆分到 sourceScenePatch.beat_ids 与 newScene.beat_ids");
        }
        const beatSet = new Set(movedBeatIds);
        const retainedBeatSet = new Set(retainedBeatIds);
        for (const shot of allShots.filter(item => entry.shotIds.includes(String(item.id || "")))) {
            const allowedBeats = movedIds.has(String(shot.id || "")) ? beatSet : retainedBeatSet;
            if ((Array.isArray(shot.story_beat_ids) ? shot.story_beat_ids : []).some((id: unknown) => !allowedBeats.has(String(id)))) throw new Error(`镜头 ${String(shot.id)} 的 story_beat_ids 与拆分后的场次 beat_ids 不一致`);
        }
    }
    const segments = clipRows(source.segments);
    for (const segment of segments) {
        const members = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String);
        const movedCount = members.filter((id: string) => movedIds.has(id)).length;
        if (movedCount > 0 && movedCount !== members.length) throw new Error(`待迁镜头会拆开 Clip ${String(segment.id || "")}; 请先调整 Clip 边界`);
    }
    Object.assign(originalRow, op.sourceScenePatch);
    const originalIndex = scriptScenes.findIndex(row => String(row.id || "") === String(originalRow.id || ""));
    source.script_scenes = [...scriptScenes.slice(0, originalIndex + 1), structuredClone(op.newScene), ...scriptScenes.slice(originalIndex + 1)];
    source.shots = allShots.map(shot => {
        if (!movedIds.has(String(shot.id || ""))) return shot;
        const usages = clipRows(shot.subject_usages);
        const priorEnvironmentUsage = usages.find(usage => {
            const subject = subjects.find(row => String(row.id || "") === String(usage.subjectId || ""));
            return subject?.entityRef?.kind === "scene" && (Array.isArray(usage.referencePurpose) ? usage.referencePurpose : []).map(String).includes("environment");
        });
        const nextUsage = { ...(priorEnvironmentUsage || {}), subjectId: op.environmentSubjectId, presentation: "state_context",
            pictureBindingMode: "explicit", pictureBindingIds: [op.environmentPictureBindingId], referencePurpose: ["environment"],
            continuityFactIds: [], stateRequirements: [] };
        const resolvedEnvironment = resolveSubjectPictureBindingIds(environmentSubject, nextUsage);
        if (resolvedEnvironment.issues.length || !resolvedEnvironment.bindingIds.includes(op.environmentPictureBindingId)) {
            throw new Error(`新环境图片绑定无法用于镜头 ${String(shot.id)}：${resolvedEnvironment.issues.join("；") || "指定绑定未解析"}`);
        }
        const nextUsages = usages.filter(usage => usage !== priorEnvironmentUsage);
        nextUsages.push(nextUsage);
        const oldEnvironmentSubjectId = priorEnvironmentUsage ? String(priorEnvironmentUsage.subjectId || "") : "";
        const keyframes = clipRows(shot.keyframes).map(frame => {
            const mapping = record(frame.subjectPictureBindingIds);
            if (oldEnvironmentSubjectId && Array.isArray(mapping[oldEnvironmentSubjectId])) {
                const next = { ...mapping };
                delete next[oldEnvironmentSubjectId];
                next[op.environmentSubjectId] = [op.environmentPictureBindingId];
                return { ...frame, subjectPictureBindingIds: next };
            }
            return frame;
        });
        return { ...shot, source_scene_id: op.newScene.id, scene_id: op.newScene.scene_id, subject_usages: nextUsages, keyframes };
    });
    const oldBlocks = Array.isArray(originalRow.blocks) ? originalRow.blocks : [originalRow];
    const oldBlockIds = new Set(oldBlocks.map((block: Record<string, any>) => String(block.id || "")).filter(Boolean));
    const anchorRemap = new Map<string, string>();
    if (!incomingBlocks.length) anchorRemap.set(String(originalRow.id || ""), String(op.newScene.id));
    for (const oldBlock of oldBlocks) {
        const oldBlockId = String(oldBlock.id || "");
        if (!oldBlockId || oldBlockId === String(originalRow.id || "") && !incomingBlocks.length) continue;
        const oldBeats = new Set(Array.isArray(oldBlock.beat_ids) ? oldBlock.beat_ids.map(String) : []);
        if (!oldBeats.size) continue;
        const matches = incomingBlocks.filter((block: Record<string, any>) => Array.isArray(block.beat_ids) && block.beat_ids.some((id: unknown) => oldBeats.has(String(id))));
        if (matches.length === 1) anchorRemap.set(oldBlockId, String(matches[0].id || ""));
    }
    for (const event of clipRows(source.ledger?.events)) {
        if (!movedIds.has(String(event.shot_id || ""))) continue;
        const anchor = record(event.source_anchor), oldBlockId = String(anchor.block_id || "");
        if (!oldBlockId || !oldBlockIds.has(oldBlockId)) continue;
        if (!anchorRemap.has(oldBlockId)) throw new Error(`连续性事件 ${String(event.id || "")} 的来源正文块 ${oldBlockId} 无法映射到新场次正文块`);
        event.source_anchor = { ...anchor, block_id: anchorRemap.get(oldBlockId) };
    }
    const story = record(source.story);
    if (Array.isArray(story.beats)) story.beats = story.beats.map((beat: Record<string, any>) => movedBeatIds.includes(String(beat.id || ""))
        ? { ...beat, scene_id: op.newScene.scene_id }
        : beat);
    const ledger = record(source.ledger);
    const digestSceneBlock = (scene: Record<string, any>) => {
        const block = { ...scene };
        for (const key of Object.keys(block)) if (key.startsWith("display_") || ["note", "notes", "color", "layout", "bounds", "collapsed", "hidden"].includes(key)) delete block[key];
        if (typeof block.text === "string") block.text = block.text.replace(/\r\n?/g, "\n").split("\n").map((line: string) => line.replace(/[ \t]+$/g, "")).join("\n").trim();
        return crypto.createHash("sha256").update(canonicalProduction({ scene_id: String(scene.scene_id || scene.id || ""), block })).digest("hex");
    };
    if (Array.isArray(ledger.coverage)) {
        const movedEventIds = new Set(clipRows(ledger.events).filter(event => movedIds.has(String(event.shot_id || ""))).map(event => String(event.id || "")));
        const retainedEventIds = new Set(clipRows(ledger.events).filter(event => !movedIds.has(String(event.shot_id || ""))).map(event => String(event.id || "")));
        const rows: Record<string, any>[] = [];
        for (const coverage of clipRows(ledger.coverage)) {
            if (String(coverage.source_anchor?.block_id || "") !== String(originalRow.id || "")) { rows.push(coverage); continue; }
            const coverageShots = Array.isArray(coverage.shot_ids) ? coverage.shot_ids.map(String) : [];
            const retainedShots = coverageShots.filter((id: string) => !movedIds.has(id));
            const movedShots = coverageShots.filter((id: string) => movedIds.has(id));
            const retainedEvents = Array.isArray(coverage.event_ids) ? coverage.event_ids.filter((id: unknown) => retainedEventIds.has(String(id))) : coverage.event_ids;
            const movedEvents = Array.isArray(coverage.event_ids) ? coverage.event_ids.filter((id: unknown) => movedEventIds.has(String(id))) : coverage.event_ids;
            if (retainedShots.length) rows.push({ ...coverage, source_digest: digestSceneBlock(originalRow), shot_ids: retainedShots, event_ids: retainedEvents });
            if (movedShots.length) {
                const anchorBlockId = incomingBlocks.length ? String(anchorRemap.get(String(originalRow.id || "")) || "") : String(op.newScene.id);
                if (!anchorBlockId) throw new Error(`连续性覆盖 ${String(coverage.id || "")} 无法映射到新场次正文块`);
                rows.push({ ...coverage, id: retainedShots.length ? `${String(coverage.id || "COV")}:${String(op.newScene.id)}` : coverage.id,
                    source_anchor: { ...record(coverage.source_anchor), block_id: anchorBlockId }, source_digest: digestSceneBlock(op.newScene), shot_ids: movedShots, event_ids: movedEvents });
            }
            if (!retainedShots.length && !movedShots.length) rows.push(coverage);
        }
        ledger.coverage = rows;
    }
    invalidateStructure(director);
    projectDirector(draft);
}

export function reorderDirectorScenes(draft: EpisodeProductionData, op: Op<"reorder_director_scenes">) {
    const director = draft.director;
    if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次重排仅支持 Subject Prompt Assembly v2 正式源稿");
    const source = director.source as Record<string, any>;
    const scriptScenes = clipRows(source.script_scenes);
    const currentIds = scriptScenes.map(row => String(row.id || ""));
    if (op.ids.length !== currentIds.length || new Set(op.ids).size !== op.ids.length || op.ids.some((id: string) => !currentIds.includes(id))) {
        throw new Error("场次重排必须一次包含全部场次，且不重复、不遗漏");
    }
    const byId = new Map(scriptScenes.map(row => [String(row.id || ""), row]));
    source.script_scenes = op.ids.map((id: string) => byId.get(id)!);
    invalidateStructure(director);
    projectDirector(draft);
}

export function mergeScenes(draft: EpisodeProductionData, op: Op<"merge_director_scenes">) {
    const director = draft.director;
    if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次合并仅支持 Subject Prompt Assembly v2 正式源稿");
    const source = director.source as Record<string, any>;
    const scriptScenes = clipRows(source.script_scenes);
    const byId = new Map(scriptScenes.map(row => [String(row.id || ""), row]));
    if (!op.sceneIds.includes(op.targetSceneId)) throw new Error("合并目标场次必须包含在待合并场次内");
    const merging = op.sceneIds.map((id: string) => {
        const row = byId.get(id);
        if (!row) throw new Error(`待合并场次不存在：${id}`);
        return row;
    });
    // 一个场次只对应一个环境；跨环境合并会破坏环境参考。未登记环境的场次继承目标环境。
    const declared = [...new Set(merging.map(row => String(row.scene_id || "")).filter(Boolean))];
    if (declared.length > 1) throw new Error("只能合并同一环境的场次；跨环境请先改环境或保持分开");
    const inheritedEnvironment = declared[0] || String(byId.get(op.targetSceneId)?.scene_id || "");
    const blocksOf = (row: Record<string, any>) => Array.isArray(row.blocks) && row.blocks.length ? row.blocks.map(record) : [row];
    const mergedBlocks: Record<string, any>[] = [];
    const seen = new Set<string>();
    for (const row of merging) {
        for (const block of blocksOf(row)) {
            const blockId = String(block.id || "");
            if (blockId && seen.has(blockId)) throw new Error(`合并后的正文块 ID 重复：${blockId}`);
            if (blockId) seen.add(blockId);
            mergedBlocks.push(structuredClone(block));
        }
    }
    const target = byId.get(op.targetSceneId)!;
    const removedIds = new Set(op.sceneIds.filter((id: string) => id !== op.targetSceneId));
    const targetBlocks = Array.isArray(target.blocks) && target.blocks.length ? mergedBlocks : [mergedBlocks[0]];
    const mergedRow = {
        ...target,
        ...(op.title ? { scene_name: op.title } : {}),
        ...(inheritedEnvironment ? { scene_id: inheritedEnvironment } : {}),
        blocks: targetBlocks,
        ...(Array.isArray(target.beat_ids) || merging.some(row => Array.isArray(row.beat_ids))
            ? { beat_ids: [...new Set(merging.flatMap(row => Array.isArray(row.beat_ids) ? row.beat_ids.map(String) : []))] } : {}),
    };
    const firstIndex = Math.min(...op.sceneIds.map((id: string) => scriptScenes.findIndex(row => String(row.id || "") === id)));
    const keptScenes = scriptScenes.filter(row => !removedIds.has(String(row.id || "")) && String(row.id || "") !== op.targetSceneId);
    const insertAt = scriptScenes.slice(0, firstIndex).filter(row => keptScenes.includes(row)).length;
    source.script_scenes = [...keptScenes.slice(0, insertAt), mergedRow, ...keptScenes.slice(insertAt)];
    const remapSceneId = (value: unknown) => removedIds.has(String(value || "")) ? op.targetSceneId : value;
    if (Array.isArray(source.shots)) source.shots = source.shots.map((shot: Record<string, any>) => ({
        ...shot, source_scene_id: remapSceneId(shot.source_scene_id),
    }));
    const ledger = record(source.ledger);
    if (Array.isArray(ledger.coverage)) ledger.coverage = ledger.coverage.map((coverage: Record<string, any>) => {
        const anchor = record(coverage.source_anchor);
        return removedIds.has(String(anchor.block_id || "")) ? { ...coverage, source_anchor: { ...anchor, block_id: op.targetSceneId } } : coverage;
    });
    invalidateStructure(director);
    projectDirector(draft);
}

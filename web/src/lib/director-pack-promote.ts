import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import { nanoid } from "nanoid";

import { orderedPackGroups, packBoundaries, packStoryboard, type DirectorPackSegment, type DirectorPack, type DirectorPackShot } from "@/lib/director-pack";
import { importPackRefs, type ImportedReference } from "@/lib/director-pack-assets";
import { collectPackClips, packClipsFromProject } from "@/lib/director-pack-canvas";
import {
    applyBackendCanvasOperations, editEpisodeProduction, ensureEpisodeCanvas, fetchBackendProject,
    fetchEpisodeProduction, publishEpisodeProduction, syncEpisodeProductionClips,
    type DramaEpisode, type EpisodeProduction,
} from "@/services/backend-api";

export type PromoteStage = "refs" | "init" | "write" | "publish" | "sync" | "apply";
export type PackImportOptions = { packName: string; refs: boolean; prompts: boolean };

function assertEmptyTarget(production: EpisodeProduction) {
    const { draft } = production;
    const source = draft.director?.source;
    const populated = ["script_scenes", "shots", "segments", "subject_registry", "character_registry", "scene_registry", "utterances", "asset_plan", "asset_cards"]
        .some(key => Array.isArray(source?.[key]) && source[key].length);
    if (populated || draft.shots?.length || draft.clipGroups?.length || production.published || draft.director?.executionAuthorized) {
        throw new Error("这一集已有制作内容，拒绝覆盖。请新建空集导入，或仅将参考图导入资产库");
    }
}

/** 只从白名单镜头字段重建新稿。绝不接收来自 ZIP 的工作流、授权、运行状态或画布地址。 */
function canWritePrompt(segment: DirectorPackSegment, imageCount: number) {
    if (!validateH3SixSectionPrompt(segment.prompt).ok || !imageCount) return false;
    return [...segment.prompt.matchAll(/<Picture\s+(\d+)>/gi)].every(match => Number(match[1]) >= 1 && Number(match[1]) <= imageCount);
}

function storyboardSource(pack: DirectorPack, rows: DirectorPackShot[], bindings: Map<number, ImportedReference[]>) {
    const scenes = new Map<number, { id: string; scene_name: string }>();
    const grouped = new Map<string, string[]>();
    const shots = rows.map((row, index) => {
        const scene = scenes.get(row.sceneIndex) || { id: `scene-${nanoid()}`, scene_name: row.sceneName || `场次 ${scenes.size + 1}` };
        scenes.set(row.sceneIndex, scene);
        const id = `shot-${nanoid()}`;
        const ids = grouped.get(row.segmentId) || [];
        ids.push(id);
        grouped.set(row.segmentId, ids);
        return {
            id, source_scene_id: scene.id, scene_id: scene.id, timeline_id: "main", story_order: index,
            title: row.title, visual: row.visual, action: row.action, camera: row.camera,
            duration_frames: row.durationFrames, ...(row.dialogues.length && { dialogues: row.dialogues }), videoPrompt: row.videoPrompt, imagePrompt: row.imagePrompt,
        };
    });
    const fps = pack.timeline.output.fps;
    const segments = pack.timeline.segments.map((segment, index) => ({
        id: segment.id, shot_ids: grouped.get(segment.id)!, duration: segment.frameCount / fps, mode: "Ref2VA",
        // 旧包的时间行不冒充六段成稿；保留原文，供再导出和后续撰写。
        ...(!canWritePrompt(segment, bindings.get(index + 1)?.length || 0) && { importedDraftPrompt: segment.prompt }),
    }));
    return {
        fps_num: fps, fps_den: 1, shots, segments, script_scenes: [...scenes.values()],
        scene_registry: [...scenes.values()].map(scene => ({ id: scene.id, name: scene.scene_name })),
        continuity_enabled: pack.timeline.output.continuityEnabled,
        continuity_overlap_frames: pack.timeline.output.continuityOverlapFrames,
    };
}

/** 与 Studio 脚本阶段相同：先只投影结构，后按正式 targetId 写 H3；不编译、不提交媒体任务。 */
async function writeCanvas(canvasId: string, sourceHash: string, pack: DirectorPack, bindings: Map<number, ImportedReference[]>) {
    const { project } = await fetchBackendProject(canvasId);
    const clips = packClipsFromProject(project);
    let drafts = 0;
    const operations = pack.groups.map(({ segment, index }) => {
        const target = clips.get(segment.id);
        if (!target) throw new Error(`未找到第 ${index} 段对应的 H3 节点`);
        const refs = bindings.get(index) || [];
        const complete = canWritePrompt(segment, refs.length);
        if (!complete) drafts++;
        return {
            type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.segmentId,
            patch: {
                ...(complete && { prompt: segment.prompt, promptCustom: true, promptSourceHash: sourceHash }),
                taskMode: "ref2va", referenceBindings: refs, referenceOrder: refs.map(ref => ref.id),
            },
            patchDelete: ["refItems"],
        };
    });
    await applyBackendCanvasOperations(canvasId, operations, Number(project.revision));
    const saved = await collectPackClips(canvasId);
    for (const { segment, index } of pack.groups) {
        const target = saved.get(segment.id);
        const refs = bindings.get(index) || [];
        if (!target || target.images.length !== refs.length || refs.some((ref, i) => target.images[i].storageKey !== ref.storageKey || target.images[i].role !== ref.role)
            || (canWritePrompt(segment, refs.length) && target.prompt !== segment.prompt.trim())) {
            throw new Error(`第 ${index} 段的画布提示词或参考图顺序回读不一致`);
        }
    }
    for (const edge of packBoundaries(pack.timeline.segments)) {
        const clip = saved.get(edge.from);
        if (edge.tailFrame !== Boolean(clip?.tailFrame) || edge.motionContext !== Boolean(clip?.motionContext)
            || edge.videoContinuation !== Boolean(clip?.videoContinuation)) throw new Error("画布承接设置与导入包不一致");
    }
    return drafts;
}

export async function promoteImportedPack(input: {
    episode: DramaEpisode;
    pack: DirectorPack;
    options: PackImportOptions;
    onStage?: (stage: PromoteStage) => void;
}) {
    const { episode, pack, options, onStage } = input;
    if (!options.refs && !options.prompts) throw new Error("请至少选择一项导入内容");
    const rows = options.prompts ? packStoryboard(pack.timeline) : [];
    const groups = options.refs ? orderedPackGroups(pack) : [];
    if (!options.prompts && !groups.some(group => group.images.length)) throw new Error("这个包没有可导入的参考图");
    let production = options.prompts ? (await fetchEpisodeProduction(episode.id)).production : null;
    if (production) assertEmptyTarget(production);
    let uploaded = 0;
    let status = "";
    try {
        onStage?.("refs");
        const refs = await importPackRefs({ episodeId: episode.id, dramaId: episode.dramaId, packName: options.packName, groups });
        uploaded = refs.uploaded;
        if (refs.failed) throw new Error(`${refs.failed} 张图片导入失败，未写入分镜`);
        if (!production) return { clips: 0, shots: 0, uploaded, drafts: 0 };
        onStage?.("init");
        const canvasId = episode.canvasId || (await ensureEpisodeCanvas(episode.id)).context.canvasId;
        if (!production.draft.director) {
            production = (await editEpisodeProduction(episode.id, production.revision, [{ type: "set_director_brief", brief: `《${episode.title}》导演包导入` }])).production;
            status = "已初始化空稿";
        }
        const director = production.draft.director;
        if (!director) throw new Error("无法初始化制作稿");
        const source = storyboardSource(pack, rows, refs.bindings);
        onStage?.("write");
        production = (await editEpisodeProduction(episode.id, production.revision, [
            { type: "set_director_production", director: { ...director, boundaries: packBoundaries(pack.timeline.segments), source: { ...director.source, ...source } } },
            ...pack.groups.flatMap(({ segment, index }) => {
                const additions = refs.bindings.get(index);
                return additions?.length ? [{ type: "set_segment_reference_policy" as const, segmentId: segment.id, mode: "manual" as const,
                    order: additions.map(ref => ref.id), additions, disabled: [] }] : [];
            }),
        ])).production;
        status = `已写入 ${rows.length} 镜、${source.segments.length} 段`;
        onStage?.("publish");
        production = (await publishEpisodeProduction(episode.id, production.revision, "director")).production;
        status += "并发布";
        onStage?.("sync");
        await syncEpisodeProductionClips(episode.id, { allowBlocked: true, allowEmptySegment: true });
        onStage?.("apply");
        const drafts = await writeCanvas(canvasId, production.draft.director!.sourceHash, pack, refs.bindings);
        const saved = (await fetchEpisodeProduction(episode.id)).production.draft.director?.source;
        const segments = Array.isArray(saved?.segments) ? saved.segments : [];
        if (segments.length !== source.segments.length || !Array.isArray(saved?.shots) || saved.shots.length !== rows.length) {
            throw new Error("回读的镜头或 Clip 数量与导入包不一致");
        }
        for (const { index, segment } of pack.groups) {
            const { state } = segments.find(item => item.id === segment.id) ?? {};
            const expected = refs.bindings.get(index) || [];
            const sent = (state?.references || []).filter((item: { sent?: boolean }) => item.sent);
            if (!state || sent.length !== expected.length || expected.some((item, i) => sent[i]?.storageKey !== item.storageKey)
                || (canWritePrompt(segment, expected.length) && state.promptStatus !== "ready")) {
                throw new Error(`第 ${index} 段的提示词或实际提交图片未通过回读验证`);
            }
        }
        return { clips: source.segments.length, shots: rows.length, uploaded, drafts };
    } catch (error) {
        const state = [uploaded ? `已入库 ${uploaded} 张参考图` : "", status].filter(Boolean).join("，");
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(state ? `${state}，未自动回滚。请先核对当前集和资产库，勿重复导入。${detail}` : detail);
    }
}

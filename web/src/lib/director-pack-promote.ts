import { compilationHash, productionBytesHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import localforage from "localforage";
import { nanoid } from "nanoid";

import { orderedPackGroups, packBoundaries, packStoryboard, type DirectorPackSegment, type DirectorPack, type DirectorPackShot } from "@/lib/director-pack";
import { importPackRefs, type ImportedReference } from "@/lib/director-pack-assets";
import { collectPackClips, packClipsFromProject } from "@/lib/director-pack-canvas";
import {
    applyBackendCanvasOperations, BackendApiError, editEpisodeProduction, ensureEpisodeCanvas, fetchBackendProject,
    fetchBackendCanvasOperationReceipt, fetchBackendDramaEpisode, fetchEpisodeProduction, getBackendUrl,
    publishEpisodeProduction, syncEpisodeProductionClips,
    type DramaEpisode, type EpisodeProduction,
} from "@/services/backend-api";

export type PromoteStage = "refs" | "init" | "write" | "publish" | "sync" | "apply";
export type PackImportOptions = { packName: string; refs: boolean; prompts: boolean };

type PackCanvasWrite = {
    operationId: string;
    canvasId: string;
    canvasRevision: number;
    productionRevision: number;
    publishedVersion: number;
    sourceHash: string;
    packHash: string;
    operations: Array<Record<string, unknown>>;
    bindings: Array<[number, ImportedReference[]]>;
    uploaded: number;
    drafts: number;
};

class PackWriteRejected extends Error {}

const pendingWrites = localforage.createInstance({ name: "infinite-canvas", storeName: "director_pack_h3_writes_v1" });

function packWriteIdentity(pack: DirectorPack, groups: DirectorPack["groups"], refs: boolean) {
    return compilationHash(["director-pack-h3-v1", refs, pack.timeline,
        pack.groups.map(({ index, segment }) => [index, segment]),
        groups.map(group => [group.index, group.images.map(image => [image.name, image.role, productionBytesHash(image.bytes)])]),
    ]);
}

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

/** 投影完成后冻结一次画布写入。只写 H3 输入，不编译、不提交媒体任务。 */
async function prepareCanvasWrite(canvasId: string, sourceHash: string, pack: DirectorPack, bindings: Map<number, ImportedReference[]>) {
    const { project } = await fetchBackendProject(canvasId);
    const clips = packClipsFromProject(project);
    const canvasRevision = Number(project.revision);
    if (!Number.isSafeInteger(canvasRevision) || canvasRevision < 0) throw new Error("无法确认画布版本，未写入 H3");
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
    return { canvasRevision, operations, drafts };
}

async function verifyCanvasWrite(episodeId: string, write: PackCanvasWrite, pack: DirectorPack, shotCount: number) {
    const bindings = new Map(write.bindings);
    const saved = await collectPackClips(write.canvasId);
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
    const production = (await fetchEpisodeProduction(episodeId, new AbortController().signal)).production;
    if (production.publishedVersion !== write.publishedVersion) throw new Error("分集发布版本已变化，请核对当前制作稿");
    const source = production.draft.director?.source;
    const segments = Array.isArray(source?.segments) ? source.segments : [];
    if (segments.length !== pack.timeline.segments.length || !Array.isArray(source?.shots) || source.shots.length !== shotCount) {
        throw new Error("回读的镜头或 Clip 数量与导入包不一致");
    }
    for (const { index, segment } of pack.groups) {
        const { state } = segments.find(item => item.id === segment.id) ?? {};
        const expected = bindings.get(index) || [];
        const sent = (state?.references || []).filter((item: { sent?: boolean }) => item.sent);
        if (!state || sent.length !== expected.length || expected.some((item, i) => sent[i]?.storageKey !== item.storageKey)
            || (canWritePrompt(segment, expected.length) && state.promptStatus !== "ready")) {
            throw new Error(`第 ${index} 段的提示词或实际提交图片未通过回读验证`);
        }
    }
    return { clips: segments.length, shots: shotCount, uploaded: write.uploaded, drafts: write.drafts };
}

/** 只有用户重新提交同一包才恢复；原命令的版本、目标与操作 ID 不得重新生成。 */
async function finishCanvasWrite(input: {
    episode: DramaEpisode; backend: string; key: string; write: PackCanvasWrite;
    pack: DirectorPack; shotCount: number; resume: boolean;
}) {
    const { episode, backend, key, write, pack, shotCount, resume } = input;
    const signal = new AbortController().signal;
    let committed = false;
    if (resume) {
        const [current, { production }] = await Promise.all([
            fetchBackendDramaEpisode(episode.id, signal),
            fetchEpisodeProduction(episode.id, signal),
        ]);
        if (current.episode?.canvasId !== write.canvasId || current.episode.dramaId !== episode.dramaId
            || production.archivedAt || production.publishedVersion !== write.publishedVersion) {
            throw new Error("原分集、画布或发布版本已变化，未覆盖当前制作内容");
        }
        const receipt = await fetchBackendCanvasOperationReceipt(write.canvasId, write.operationId);
        if (typeof receipt.committed !== "boolean") throw new Error("无法确认原 H3 写入回执，请稍后重试");
        committed = receipt.committed;
        if (!committed && (production.revision !== write.productionRevision || production.draft.director?.sourceHash !== write.sourceHash)) {
            throw new Error("制作稿在导入后已修改，未覆盖当前制作内容");
        }
    }
    if (getBackendUrl() !== backend) throw new Error("Backend 已切换，未恢复原导入");
    if (!committed) {
        // baseRevision 允许合并；此处需要严格版本，防止在断线期间覆盖已编辑或已移除的 Clip。
        try {
            const result = await applyBackendCanvasOperations(write.canvasId, write.operations, write.canvasRevision,
                write.operationId, undefined, { strictRevision: true });
            if (!result.ok || result.operationId !== write.operationId) throw new Error("H3 写入结果未知，请重试同一个包核对回执");
        } catch (error) {
            if (error instanceof BackendApiError
                && (error.status === 400 || error.details.code === "REVISION_CONFLICT" || error.details.code === "OPERATION_ID_REUSED")) {
                await pendingWrites.removeItem(key);
                throw new PackWriteRejected(`后台已拒绝原写入，未覆盖当前画布；请核对失败原因：${error.message}`);
            }
            throw error;
        }
    }
    const result = await verifyCanvasWrite(episode.id, write, pack, shotCount);
    // 清理失败不会改变已核验的导入结果；下次只查原回执及当前画布。
    await pendingWrites.removeItem(key).catch(() => {});
    return result;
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
    const backend = getBackendUrl();
    let production = options.prompts ? (await fetchEpisodeProduction(episode.id)).production : null;
    if (getBackendUrl() !== backend) throw new Error("Backend 已切换，未开始导入");
    const key = compilationHash([backend, episode.dramaId, episode.id]);
    const packHash = options.prompts ? packWriteIdentity(pack, groups, options.refs) : "";
    if (production) {
        const pending = await pendingWrites.getItem<PackCanvasWrite>(key);
        if (pending?.packHash === packHash) {
            onStage?.("apply");
            try {
                return await finishCanvasWrite({ episode, backend, key, write: pending, pack, shotCount: rows.length, resume: true });
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`H3 恢复未完成：${detail}`);
            }
        }
        assertEmptyTarget(production);
    }
    let retrySaved = false;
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
        const synced = (await syncEpisodeProductionClips(episode.id, { allowBlocked: true, allowEmptySegment: true })).production;
        const sourceHash = synced.draft.director?.sourceHash;
        if (getBackendUrl() !== backend || synced.publishedVersion !== production.publishedVersion || !sourceHash
            || sourceHash !== production.draft.director?.sourceHash) throw new Error("同步期间制作稿或 Backend 已变化，未写入 H3");
        onStage?.("apply");
        const prepared = await prepareCanvasWrite(canvasId, sourceHash, pack, refs.bindings);
        const write: PackCanvasWrite = {
            ...prepared, operationId: `director-pack-h3:${nanoid()}`, canvasId, productionRevision: synced.revision,
            publishedVersion: synced.publishedVersion, sourceHash, packHash, bindings: [...refs.bindings], uploaded,
        };
        await pendingWrites.setItem(key, write);
        retrySaved = true;
        return await finishCanvasWrite({ episode, backend, key, write, pack, shotCount: rows.length, resume: false });
    } catch (error) {
        const state = [uploaded ? `已入库 ${uploaded} 张参考图` : "", status].filter(Boolean).join("，");
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof PackWriteRejected) throw new Error(`${state}；${detail}`);
        if (retrySaved) throw new Error(`${state}；H3 写入未确认。可在同一浏览器、同一分集用相同选项重新提交这个包，继续原写入。${detail}`);
        throw new Error(state ? `${state}，未自动回滚。请先核对当前集和资产库，勿重复导入。${detail}` : detail);
    }
}

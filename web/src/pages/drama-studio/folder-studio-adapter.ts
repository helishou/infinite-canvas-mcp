import { authorFps } from "@basketikun/canvas-agent/drama/author-timing";
import type { EpisodeProduction } from "@/services/backend-api";
import type { StudioAsset, StudioClipMedia, StudioEpisode } from "./use-studio-data";
import type { FolderSnapshot } from "@/services/folder-project-api";
import { folderMedia } from "@/services/folder-project-api";

const orderedScenes = (ep: FolderSnapshot["episodes"][string]) => ep.scenes.map(id => ep.sceneRecords[id]).filter(Boolean);
const shotSeconds=(shot:Record<string,unknown>)=>Number(shot.duration??shot.duration_seconds??0)||0;

/** Folder snapshot → the exact view model consumed by the original DramaStudioInner.
 * No database row is created or imported; every value is derived from formal files. */
export function folderStudioEpisodes(snapshot: FolderSnapshot): StudioEpisode[] {
    const rows: StudioEpisode[] = [];
    const chapters = (snapshot.files ?? [])
        .filter(file => /^story\/chapters\/[0-9]+.*\.md$/.test(file.file))
        .sort((a, b) => a.file.localeCompare(b.file));
    let legacyChapterIndex=0;
    snapshot.project.episodes.forEach((id, index) => {
        const ep = snapshot.episodes[id];
        if (!ep) return;
        const clips = orderedScenes(ep).flatMap(scene => scene.clips);
        const shots = orderedScenes(ep).flatMap(scene => scene.shots);
        const selections = Object.keys(ep.selections);
        const promptCount = Object.values(ep.prompts).filter(text => String(text || "").trim()).length;
        // A recorded episode binding wins over any positional heuristic.
        // Migrated episodes with no binding proof must not borrow another
        // episode’s original; old non-migrated layouts retain their behavior.
        const chapter = ep.sourceText===undefined&&ep.sourceChapterFiles===undefined&&!ep.legacyEpisodeId ? chapters[legacyChapterIndex++] : undefined;
        const bound=ep.sourceChapterFiles?.flatMap(binding=>{const row=chapters.find(ch=>ch.file===binding.file);return row?[{no:binding.no,id:binding.file,title:binding.title,body:row.text,sourceFormat:binding.sourceFormat}]:[];});
        rows.push({
            id, no: index + 1, title: ep.title || `第 ${index + 1} 集`,
            synopsis: String(ep.script || "").slice(0, 160),
            fullPlot: ep.script || "",
            ...(ep.sourceText!==undefined?{sourceText:ep.sourceText,sourceFormat:ep.sourceFormat}:bound?.length?{sourceFormat:bound[0].sourceFormat}:{}),
            sourceChapters: bound??(ep.sourceText!==undefined ? (ep.sourceText?[{no:1,id:`episode:${id}`,title:ep.title,body:ep.sourceText,sourceFormat:ep.sourceFormat??"novel"}]:[]) : chapter ? [{ no: 1, id: chapter.file, title: `第 ${index + 1} 段`, body: chapter.text, sourceFormat: "novel" }] : []),
            canvasId: null,
            archived:Boolean(ep.archivedAt),
            status: ep.archivedAt ? "已完成" : selections.length === clips.length && clips.length > 0 ? "已完成" : "待生成",
            progress: ep.archivedAt ? 4 : clips.length > 0 ? Math.min(4, Math.round((selections.length / clips.length) * 4)) : 0,
            stage: shots.length > 0 ? "shots" : ep.script.trim() ? "script" : "draft",
            stageCurrent: null, doneStages: [],
            hasScript: Boolean(ep.script.trim()),
            shotCount: shots.length, segmentCount: clips.length,
            publishedVersion: 0, error: null,
            jobs: { failed: 0, succeeded: selections.length, running: 0 },
            videoReady: selections.length, promptReady: promptCount,
            segmentNumbers: Object.fromEntries(clips.map((clip, i) => [clip.id, i + 1])),
        });
    });
    return rows;
}

export function folderStudioAssets(snapshot: FolderSnapshot): StudioAsset[] {
    return Object.values(snapshot.assets).map(asset => {
        const looks = Object.values(asset.looks || {}) as Array<Record<string, unknown>>;
        const images = looks.flatMap(look => [look.portrait, look.fullbody, look.main]
            .filter((f): f is string => typeof f === "string" && f.length > 0));
        const cover = images[0] ? folderMedia(snapshot, `assets/${asset.kind === "character" ? "characters" : asset.kind === "scene" ? "scenes" : "props"}/${asset.id}/${images[0]}`) : undefined;
        return { id: asset.id, title: asset.name || asset.id, kind: asset.kind,
            coverUrl: cover || "", storageKey: "", note: "",
            images: images.map(f => folderMedia(snapshot, `assets/${asset.kind === "character" ? "characters" : asset.kind === "scene" ? "scenes" : "props"}/${asset.id}/${f}`) || "").filter(Boolean) };
    });
}

export function folderStudioProduction(snapshot: FolderSnapshot, episodeId: string): EpisodeProduction {
    const ep = snapshot.episodes[episodeId];
    const scenes = ep ? orderedScenes(ep).map(record => ({ id: record.id, shots: record.shots })) : [];
    const shots = scenes.flatMap(scene => scene.shots);
    const segmentByShot = new Map<string, string>();
    let segmentNo = 0;
    const clipGroups = ep ? orderedScenes(ep).flatMap(record => record.clips.map((clip) => {
        for (const shotId of clip.shotIds) segmentByShot.set(shotId, clip.id);
        return { id: clip.id, sceneId: record.id, shotIds: clip.shotIds, segmentId: clip.id,
            nodeId: null, sourceVersion: 1, segmentNo: ++segmentNo, prompt: ep.prompts[clip.id] ?? "",
            state: { promptStatus: String(ep.prompts[clip.id] ?? "").trim() ? "ready" : "none" } };
    })) : [];
    const segments = clipGroups.map(group => ({ id: group.id, shot_ids: group.shotIds,
        prompt: group.prompt, state: group.state }));
    const sceneNames = new Map<string, string>();
    for (const row of snapshot.references) {
        if (row.episodeId !== episodeId) continue;
        for (const pic of row.references) {
            if (pic.purpose === "environment" && pic.name && !sceneNames.has(pic.assetId)) sceneNames.set(pic.assetId, pic.name);
        }
    }
    const shotInputs: Record<string, { sceneAssetId?: string }> = {};
    for (const shot of shots) {
        const assetId = (shot as Record<string, unknown>).scene && typeof (shot as any).scene === "object" ? String((shot as any).scene.assetId || "") : "";
        if (assetId) shotInputs[shot.id] = { sceneAssetId: assetId };
    }
    // Portable shot durations are canonical seconds. Projected frames are
    // display compatibility only and must never override exact seconds.
    const timingSource={fps_num:(ep as unknown as Record<string,unknown>)?.fps_num??24,fps_den:(ep as unknown as Record<string,unknown>)?.fps_den??1,durationAuthority:"seconds"};
    const fps=authorFps(timingSource);
    const sourceShots = shots.map(shot => {
        const seconds = shotSeconds(shot as Record<string, unknown>);
        const sceneAssetId = (shot as Record<string, unknown>).scene && typeof (shot as any).scene === "object" ? String((shot as any).scene.assetId || "") : "";
        return { ...shot, segment_id: segmentByShot.get(shot.id) ?? "",
            scene_name: sceneNames.get(sceneAssetId) || "",
            duration_seconds: seconds, duration_frames: Math.round(seconds * fps), durationMs: seconds * 1000 };
    });
    const draft = {
        script: ep?.script ?? "",
        scenes, shots: sourceShots, clipGroups, segments,
        director: { boundaries: snapshot.continuity?.[episodeId]?.rows.flatMap(row => row.decision ? [{ from: row.from, to: row.to, ...row.decision }] : []) ?? [], workflow: { finalCutpointReviews: [], finalReviewNotes: [] }, source: {
            ...timingSource, segments, shots: sourceShots, shotInputs,
            scene_registry: [...sceneNames].map(([id, name]) => ({ id, name })),
            asset_plan: [...sceneNames].map(([id, name]) => ({ id, entity_id: id, asset_name: name, kind: "scene" })),
            script_scenes: ep ? orderedScenes(ep).map((record, i) => ({
                scene_id: record.id, scene_name: `场${i + 1}`, scene_name_resolved: `场${i + 1}`,
            })) : [],
        } },
    };
    return { episodeId, revision: 1,archivedAt:ep?.archivedAt, draft: draft as unknown as EpisodeProduction["draft"],
        published: null, publishedVersion: 0, updatedAt: new Date().toISOString() };
}

export function folderStudioClipMedia(snapshot: FolderSnapshot, episodeId: string, outdated: Record<string, boolean> = {}): StudioClipMedia[] {
    const ep = snapshot.episodes[episodeId];
    if (!ep) return [];
    const refsByClip = new Map(snapshot.references.filter(row => row.episodeId === episodeId)
        .map(row => [row.clipId, row.references]));
    const clips = orderedScenes(ep).flatMap(record => record.clips);
    return clips.map((clip, index) => {
        const selection = ep.selections[clip.id];
        // 原版审片/交付管线用 storageKey 的 "video:" 前缀识别可用成片；
        // 文件工程的选片路径仍由 folderVideoUrl 提供真实媒体地址，不写数据库。
        const storageKey = selection ? `video:${selection.file}` : "";
        const folderVideoUrl = selection ? folderMedia(snapshot, selection.file) : undefined;
        const seconds = clip.shotIds.reduce((sum, shotId) => {
            const shot = orderedScenes(ep).flatMap(r => r.shots).find(s => s.id === shotId);
            return sum + (shot ? shotSeconds(shot as Record<string, unknown>) : 0);
        }, 0);
        const bindings = (refsByClip.get(clip.id) ?? []).map((pic, ri) => ({
            id: `${clip.id}-ref-${ri + 1}`, assetId: pic.assetId, name: pic.name,
            role: pic.purpose, ordinal: pic.picture,
            url: folderMedia(snapshot, pic.file) || "",
            storageKey: "",
        }));
        return {
            id: clip.id, targetId: clip.id, title: `第 ${index + 1} 段`,
            storageKey, folderVideoUrl,
            selectedStorageKey: storageKey,
            ...(selection?.takeId?{takeSha256:selection.sha256,folderSelectedTakeId:selection.takeId}:{}),
            // 文件工程选片没有画布生成回执：输入未变也只能标 unverified；输入变化优先标 outdated。
            outputState: selection ? (outdated[clip.id] ? "outdated" : "unverified") : undefined,
            prompt: ep.prompts[clip.id] ?? "", duration: seconds,
            status: selection ? "succeeded" : "idle", inputOutdated: Boolean(outdated[clip.id]),
            archived:clip.archived===true,archivedAt:clip.archivedAt,inputLocked:clip.inputLocked===true,inputLockedAt:clip.inputLockedAt,
            referenceBindings: bindings,
            videoDimensions: undefined,
        } as unknown as StudioClipMedia;
    });
}

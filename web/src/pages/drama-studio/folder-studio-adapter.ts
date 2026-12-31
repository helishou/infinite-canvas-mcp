import type { EpisodeProduction } from "@/services/backend-api";
import type { StudioAsset, StudioClipMedia, StudioEpisode } from "./use-studio-data";
import type { FolderSnapshot } from "@/services/folder-project-api";
import { folderMedia } from "@/services/folder-project-api";

/** Folder snapshot → the exact view model consumed by the original DramaStudioInner.
 * No database row is created or imported; every value is derived from formal files. */
export function folderStudioEpisodes(snapshot: FolderSnapshot): StudioEpisode[] {
    const rows: StudioEpisode[] = [];
    snapshot.project.episodes.forEach((id, index) => {
        const ep = snapshot.episodes[id];
        if (!ep) return;
        const clips = Object.values(ep.sceneRecords).flatMap(scene => scene.clips);
        const shots = Object.values(ep.sceneRecords).flatMap(scene => scene.shots);
        const selections = Object.keys(ep.selections);
        const promptCount = Object.values(ep.prompts).filter(text => String(text || "").trim()).length;
        rows.push({
            id, no: index + 1, title: ep.title || `第 ${index + 1} 集`,
            synopsis: String(ep.script || "").slice(0, 160),
            fullPlot: ep.script || "",
            canvasId: null,
            status: selections.length === clips.length && clips.length > 0 ? "已完成" : "待生成",
            progress: clips.length > 0 ? Math.min(4, Math.round((selections.length / clips.length) * 4)) : 0,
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
    const scenes = ep ? Object.values(ep.sceneRecords).map(record => ({ id: record.id, shots: record.shots })) : [];
    const shots = scenes.flatMap(scene => scene.shots);
    const clipGroups = ep ? Object.values(ep.sceneRecords).flatMap(record => record.clips.map((clip, i) => ({
        id: clip.id, sceneId: record.id, shotIds: clip.shotIds,
        segmentNo: i + 1, prompt: ep.prompts[clip.id] ?? "",
    }))) : [];
    const draft = {
        script: ep?.script ?? "",
        scenes, shots, clipGroups,
        segments: clipGroups.map(group => ({ id: group.id, shotIds: group.shotIds, prompt: group.prompt })),
        director: { source: {
            segments: clipGroups.map(group => ({ id: group.id, prompt: group.prompt, shot_ids: group.shotIds })),
            shots: shots.map(shot => ({ id: shot.id, duration: shot.duration, visual: shot.visual ?? "" })),
        } },
    };
    return { episodeId, revision: 1, draft: draft as unknown as EpisodeProduction["draft"],
        published: null, publishedVersion: 0, updatedAt: new Date().toISOString() };
}

export function folderStudioClipMedia(snapshot: FolderSnapshot, episodeId: string): StudioClipMedia[] {
    const ep = snapshot.episodes[episodeId];
    if (!ep) return [];
    return Object.entries(ep.selections).map(([clipId, selection]) => {
        const url = folderMedia(snapshot, selection.file);
        return {
            targetId: clipId, segmentId: clipId,
            storageKey: selection.file,
            selectedStorageKey: selection.file,
            prompt: ep.prompts[clipId] ?? "",
            mediaUrl: url,
        } as unknown as StudioClipMedia;
    }).filter(row => Boolean((row as unknown as { mediaUrl?: string }).mediaUrl));
}

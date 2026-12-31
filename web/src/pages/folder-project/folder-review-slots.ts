import { folderMedia, type FolderSnapshot } from "@/services/folder-project-api";
import type { FolderReviewSlot } from "./review-panel";

export function folderReviewSlots(snapshot: FolderSnapshot, episodeId: string): FolderReviewSlot[] {
    const ep = snapshot.episodes[episodeId];
    if (!ep) return [];
    return ep.scenes.flatMap(sceneId => (ep.sceneRecords[sceneId]?.clips ?? []).map(clip => {
        const selection = ep.selections[clip.id];
        return { id: clip.id, sceneId, src: selection && /\.(mp4|webm)$/i.test(selection.file) ? folderMedia(snapshot, selection.file) : undefined };
    }));
}

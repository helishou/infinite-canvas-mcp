import type { DramaEpisode } from "@/services/backend-api";

export function dramaWorkbenchEpisode(episodes: DramaEpisode[], requestedId?: string | null) {
    if (requestedId) {
        const selected = episodes.find(episode => episode.id === requestedId);
        if (!selected) throw new Error("EPISODE_OUTSIDE_DRAMA");
        return selected;
    }
    return episodes.reduce<DramaEpisode | undefined>((latest, episode) =>
        !latest || episode.episodeNumber > latest.episodeNumber ? episode : latest,
        undefined,
    );
}

export function dramaWorkbenchPath(dramaId: string, episodeId?: string, workspace?: string) {
    const query = new URLSearchParams({ dramaId });
    if (episodeId) query.set("episodeId", episodeId);
    if (workspace) query.set("workspace", workspace);
    return `/drama-studio?${query}`;
}

// Bookmarks from the retired series dialog resolve to real Studio workspaces.
export function migrateSeriesLocation(search: URLSearchParams): URLSearchParams | null {
    if (search.get("workspace") !== "series" && !search.has("seriesView") && !search.has("seriesTab")) return null;
    const next = new URLSearchParams(search);
    const tab = next.get("seriesTab");
    const view = next.get("seriesView");
    for (const key of ["workspace", "seriesView", "seriesTab", "studioTab", "studioSection"]) next.delete(key);
    if (tab === "assets" || view === "shared") next.set("studioTab", "assets");
    else if (["topic", "outline", "settings", "info"].includes(tab || "")) {
        next.set("studioTab", "settings"); next.set("studioSection", "work");
    } else next.set("workspace", "story");
    return next;
}

/** File and database authoring are different authorities inside the same workbench. */
export function folderWorkbenchPath() {
    return "/drama-studio?source=folder";
}
export function isFolderWorkbench(search: URLSearchParams) {
    return search.getAll("source").length === 1 && search.get("source") === "folder";
}

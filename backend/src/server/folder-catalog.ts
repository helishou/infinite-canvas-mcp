import fs from "node:fs";
import path from "node:path";

export type FolderCatalogEntry = {
    directory: string;
    id: string;
    title: string;
    formatVersion: number;
    episodeCount: number;
};

/** Read-only, one-level scan of the fixed canvas-data folder-projects root.
 * Ignores symlinks and malformed manifests; never writes or deletes anything. */
export function listFolderProjects(root: string): FolderCatalogEntry[] {
    const projects: FolderCatalogEntry[] = [];
    if (!fs.existsSync(root)) return projects;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const dir = path.join(root, entry.name);
        const manifest = path.join(dir, "project.json");
        if (!fs.existsSync(manifest)) continue;
        try {
            const raw = JSON.parse(fs.readFileSync(manifest, "utf8"));
            if (typeof raw?.id !== "string" || typeof raw?.title !== "string") continue;
            projects.push({
                directory: dir,
                id: raw.id,
                title: raw.title,
                formatVersion: Number(raw.formatVersion ?? 1),
                episodeCount: Array.isArray(raw.episodes) ? raw.episodes.length : 0,
            });
        } catch { /* skip an invalid manifest without exposing its contents */ }
    }
    return projects.sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
}

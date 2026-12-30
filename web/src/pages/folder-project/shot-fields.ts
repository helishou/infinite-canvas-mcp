import type { FolderSnapshot } from "@/services/folder-project-api";
type Shot = FolderSnapshot["episodes"][string]["sceneRecords"][string]["shots"][number];
export const folderShotFields = ["visual", "action", "framing", "movement"] as const;
export type FolderShotField = typeof folderShotFields[number];
const cameraField = (field: FolderShotField) => field === "framing" || field === "movement";
const plain = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
export function folderShotField(shot: Shot, field: FolderShotField) {
    const camera = shot.camera;
    const nested = cameraField(field) && plain(camera);
    const value = nested ? camera[field] : shot[field];
    return { value: typeof value === "string" ? value : "", editable: (value === undefined || typeof value === "string")
        && !(cameraField(field) && camera !== undefined && camera !== null && !plain(camera)) };
}
export function patchFolderShotField(source: string, id: string, field: FolderShotField, value: string): string | null {
    try {
        const raw = JSON.parse(source);
        if (!plain(raw) || !Array.isArray(raw.shots)) return null;
        const matches = raw.shots.filter(row => plain(row) && row.id === id) as Shot[];
        if (matches.length !== 1 || !folderShotField(matches[0], field).editable) return null;
        const row = matches[0];
        if (cameraField(field) && (plain(row.camera) || !Object.hasOwn(row, field))) {
            row.camera = { ...(plain(row.camera) ? row.camera : {}), [field]: value };
        } else row[field] = value;
        return JSON.stringify(raw, null, 2) + "\n";
    } catch { return null; }
}

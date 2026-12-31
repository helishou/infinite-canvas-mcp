import type { FolderDraft, FolderSnapshot, Picture } from "@/services/folder-project-api";
import type { CanvasConnection, CanvasNodeData, Position } from "@/types/canvas";

type Clip = FolderSnapshot["episodes"][string]["sceneRecords"][string]["clips"][number];
export type FolderCanvasAssetNode = CanvasNodeData & {
    kind: "asset"; assetId: string; lookId: string; file: string; assetKind: string;
};
export type FolderCanvasClipNode = CanvasNodeData & {
    kind: "clip"; clip: Clip; sceneId: string; number: number; duration: number; references: Picture[];
};
export type FolderCanvasNode = FolderCanvasAssetNode | FolderCanvasClipNode;
const record = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const validPosition = (v: unknown): v is Position => record(v) && typeof v.x === "number" && typeof v.y === "number" && Number.isFinite(v.x) && Number.isFinite(v.y) && Math.abs(v.x) <= 1e6 && Math.abs(v.y) <= 1e6;
const assetNodeId = (assetId: string, lookId: string, file: string) => JSON.stringify(["asset", assetId, lookId, file]);
const clipNodeId = (clipId: string) => JSON.stringify(["clip", clipId]);

/** Derived graph, never an independent production authority. Stable identity is not a title or ordinal. */
export function folderCanvasGraph(snapshot: FolderSnapshot, episodeId: string) {
    const episode = snapshot.episodes[episodeId];
    const nodes: FolderCanvasNode[] = [], connections: CanvasConnection[] = [];
    if (!episode) return { nodes, connections };
    const manifest = snapshot.files.find(row => row.file === `episodes/${episodeId}/episode.json`);
    let layout: Record<string, unknown> = {};
    try {
        const raw = JSON.parse(manifest?.text ?? "{}")?.canvasLayout;
        if (record(raw) && raw.version === 1 && record(raw.positions)) layout = raw.positions;
    } catch { /* the formal project reader owns schema errors */ }
    const position = (id: string, fallback: Position) => Object.hasOwn(layout, id) && validPosition(layout[id]) ? layout[id] as Position : fallback;
    const assetNodes = new Map<string, FolderCanvasAssetNode>();
    const availableMedia = new Set(snapshot.media.map(row => row.file));
    const ensureAsset = (assetId: string, lookId: string, file: string, name: string) => {
        const id = assetNodeId(assetId, lookId, file);
        if (assetNodes.has(id)) return id;
        const assetKind = snapshot.assets[assetId]?.kind ?? "unknown";
        const n: FolderCanvasAssetNode = { id, kind: "asset", type: assetKind, assetId, lookId, file, assetKind, title: name,
            width: 220, height: 184, position: position(id, { x: 20 + (assetNodes.size % 2) * 260, y: 20 + Math.floor(assetNodes.size / 2) * 220 }) };
        assetNodes.set(id, n);
        return id;
    };
    // Stable catalog order means moving or changing a clip never shifts unrelated asset cards.
    // Unused catalog media are candidates, not fabricated connections.
    for (const asset of Object.values(snapshot.assets).sort((a,b) => a.id.localeCompare(b.id))) {
        if (!["scene","character","prop"].includes(asset.kind)) continue;
        for (const [lookId, raw] of Object.entries(asset.looks).sort(([a],[b]) => a.localeCompare(b))) {
            if (!record(raw)) continue;
            const category = asset.kind === "character" ? "characters" : asset.kind === "scene" ? "scenes" : "props";
            for (const name of [raw.portrait, raw.main, raw.fullbody]) {
                if (typeof name !== "string") continue;
                const file = `assets/${category}/${asset.id}/${name}`;
                if (availableMedia.has(file)) ensureAsset(asset.id, lookId, file, asset.name);
            }
        }
    }
    const refs = new Map(snapshot.references.filter(row => row.episodeId === episodeId).map(row => [row.clipId, row.references]));
    let index = 0;
    for (const sceneId of episode.scenes) {
        const scene = episode.sceneRecords[sceneId];
        if (!scene) continue;
        const shots = new Map(scene.shots.map(shot => [shot.id, shot]));
        for (const clip of scene.clips) {
            const id = clipNodeId(clip.id), pictures = refs.get(clip.id) ?? [];
            const number = ++index, duration = clip.shotIds.reduce((s, shot) => s + (shots.get(shot)?.duration ?? 0), 0);
            nodes.push({ id, kind: "clip", type: "video", clip, sceneId, number, duration, references: pictures, title: `#${number}`, width: 330, height: 272,
                position: position(id, { x: 620 + ((number - 1) % 3) * 400, y: 20 + Math.floor((number - 1) / 3) * 320 }) });
            for (const pic of pictures) {
                const source = ensureAsset(pic.assetId, pic.lookId, pic.file, pic.name);
                connections.push({ id: JSON.stringify([source, id, pic.picture]), fromNodeId: source, toNodeId: id, order: pic.picture, role: pic.purpose });
            }
        }
    }
    return { nodes: [...assetNodes.values(), ...nodes], connections };
}

/** Layout is view metadata in the existing episode manifest, not creative content.
 * Use the original exact baseline; the existing file merge handles concurrent independent fields. */
export function folderCanvasMoveDraft(snapshot: FolderSnapshot, episodeId: string, id: string, position: Position): FolderDraft {
    if (!validPosition(position)) throw Error("Invalid canvas position");
    if (!folderCanvasGraph(snapshot, episodeId).nodes.some(node => node.id === id)) throw Error("Unknown canvas node");
    const row = snapshot.files.find(file => file.file === `episodes/${episodeId}/episode.json`);
    if (!row) throw Error("Episode manifest unavailable");
    const raw = JSON.parse(row.text);
    if (raw.id !== episodeId || !record(raw)) throw Error("Episode identity mismatch");
    const previous = raw.canvasLayout;
    if (previous !== undefined && (!record(previous) || previous.version !== 1 || !record(previous.positions))) throw Error("Unsupported canvas layout version");
    return { file: row.file, baseline: row.text, baselineHash: row.sha256, text: JSON.stringify({
        ...raw, canvasLayout: { ...previous, version: 1, positions: { ...(previous?.positions ?? {}), [id]: position } },
    }, null, 2) + "\n" };
}

export function folderCanvasSceneRequest(episodeId: string, from: FolderCanvasNode, to: FolderCanvasNode) {
    if (from.kind !== "asset" || from.assetKind !== "scene" || to.kind !== "clip") return null;
    return { kind: "scene" as const, episodeId, sceneId: to.sceneId, targetIds: [to.clip.id], assetId: from.assetId, lookId: from.lookId };
}

import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import type { DirectorProduction, EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { compilationArtifactFreshness } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { BackendDatabase } from "../db.js";
import type { CanvasCommandContext } from "../canvas/collaboration.js";
import { directorHash, withoutDirectorProjection } from "./director.js";
import { productionModeFromH3TaskMode, synchronizeDirectorModesFromH3 } from "./h3-mode-sync.js";
import { invalidateEpisodePrompts } from "./production-edit/prompt-invalidation.js";
import { SourceHistory } from "./production-edit/source-history.js";
import { isOwnedH3ExecutionNode, type SegmentExecutionOwner } from "./segment-execution.js";
import { pruneUnboundClipVideoModels } from "./studio-clip-video-models.js";
import { cleanupDeletedClipFromDraft } from "./production-scene-archive.js";

const rows = (value: unknown): Array<Record<string, any>> => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) : [];
const idsOf = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

type Owner = SegmentExecutionOwner & { table: string; column: string };

function ownerOf(db: BackendDatabase, projectId: string): Owner | null {
    const episode = db.getDramaEpisodeByCanvasId(projectId);
    if (episode) return { id: episode.id, kind: "episode", table: "episode_productions", column: "episode_id" };
    if (db.db.prepare("SELECT 1 FROM canvas_productions WHERE project_id=?").get(projectId))
        return { id: projectId, kind: "canvas", table: "canvas_productions", column: "project_id" };
    return null;
}

/** 画布 H3 节点的段列表（按 nodeId 聚合，保留画布顺序）。 */
function canvasSegments(nodes: Array<Record<string, any>>, owner: Owner): Map<string, Array<Record<string, any>>> {
    const out = new Map<string, Array<Record<string, any>>>();
    for (const node of nodes) {
        if (!node.id || !isOwnedH3ExecutionNode(node, owner)) continue;
        out.set(String(node.id), rows(record(node.metadata).segments));
    }
    return out;
}

type Clip = Record<string, any>;
type ClipMap = ReturnType<typeof canvasSegments>;
const target = (clip: Clip) => String(record(clip.productionClipProjection).targetId || "");
const mode = (clip: Clip) => productionModeFromH3TaskMode(clip.taskMode ?? clip.mode);

/** Physical identity detects a deliberate edit. A new binding, a sibling's
 * different mode or a view-only snapshot must never rewrite the whole draft. */
function clipChanges(before: ClipMap, after: ClipMap) {
    const modes = new Set<string>();
    let structure = before.size !== after.size;
    for (const [nodeId, clips] of after) {
        const previous = before.get(nodeId);
        if (previous?.length !== clips.length) structure = true;
        const byId = new Map(previous?.map(clip => [clip.id, clip]));
        for (const [index, clip] of clips.entries()) {
            const prior = byId.get(clip.id), id = target(clip);
            if (!prior || previous?.[index]?.id !== clip.id || target(prior) !== id) {
                structure = true;
                if (!prior || target(prior) !== id) continue;
            }
            if (id && clip.id && mode(clip) && mode(clip) !== mode(prior)) modes.add(id);
        }
    }
    return { modes, structure };
}

/** Reconcile membership only on structure edits. Existing free Clips are not
 * new on every subsequent move; keep generated results on the physical Clip. */
function syncStructure(source: DirectorProduction["source"], before: ClipMap, after: ClipMap) {
    const prior = rows(source.segments);
    const beforeTargets = new Set([...before.values()].flat().map(target).filter(Boolean));
    const ordered = [...after.values()].flat().map(target).filter(Boolean);
    const orderById = new Map(ordered.map((id, index) => [id, index]));
    const kept = prior.filter(seg => !beforeTargets.has(seg.id) || orderById.has(seg.id));
    const rank = (seg: Clip) => orderById.get(seg.id) ?? ordered.length;
    kept.sort((a, b) => rank(a) - rank(b));

    const existingIds = new Set(kept.map(seg => String(seg.id)));
    for (const [nodeId, clips] of after) {
        if (!nodeId || !clips.length) continue;
        const previous = new Set(before.get(nodeId)?.map(clip => clip.id));
        for (const clip of clips) {
            if (target(clip) || !clip.id || previous.has(clip.id)) continue;
            let newId = String(clip.id), suffix = 0;
            while (existingIds.has(newId)) newId = `${clip.id}_${++suffix}`;
            existingIds.add(newId);
            kept.push({ id: newId, shot_ids: [], mode: "T2VA" });
        }
    }
    if (kept.length === prior.length && kept.every((seg, i) => seg === prior[i])) return false;
    source.segments = kept;
    return true;
}

/** One pre-edit canvas snapshot, one SQLite transaction and one revision even
 * when the browser submits taskMode and membership changes together. */
export function syncH3ProductionEdits(
    db: BackendDatabase,
    projectId: string,
    before: Record<string, any>,
    after: Record<string, any>,
    operationId: string,
    context?: CanvasCommandContext,
): Array<{ entityId: string; revision: number }> {
    if (context?.runtimeWrite || context?.source?.kind === "system" || String(context?.source?.clientId || "").startsWith("production:")) return [];
    const owner = ownerOf(db, projectId);
    if (!owner) return [];
    const beforeSegs = canvasSegments(rows(before.nodes), owner);
    const afterSegs = canvasSegments(rows(after.nodes), owner);
    if (!afterSegs.size) return [];
    const { modes, structure } = clipChanges(beforeSegs, afterSegs);
    if (!modes.size && !structure) return [];

    const row = db.db.prepare(`SELECT revision, draft_json FROM ${owner.table} WHERE ${owner.column}=?`).get(owner.id) as { revision: number; draft_json: string } | undefined;
    if (!row) return [];
    const draft = JSON.parse(row.draft_json) as EpisodeProductionData;
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) return [];

    const director = draft.director, source = director.source;
    const prior = structuredClone(source);
    const revision = row.revision + 1;
    // 画布删掉正式 Clip 段时，连同该段独占的镜头 / shotInputs / keyframes / 边界一并清理；
    // 仅 syncStructure 重写 segments 会在制作台留下无 Clip 归属的孤立镜头。
    const beforeTargets = new Set([...beforeSegs.values()].flat().map(target).filter(Boolean));
    const afterTargets = new Set([...afterSegs.values()].flat().map(target).filter(Boolean));
    const previousClips = rows(source.segments).map(segment => String(segment.id));
    const retainedShots = new Set(rows(source.segments)
        .filter(segment => afterTargets.has(String(segment.id)))
        .flatMap(segment => idsOf(segment.shot_ids)));
    let removedClips = false;
    for (const deletedTarget of beforeTargets) {
        if (afterTargets.has(deletedTarget)) continue;
        const segment = rows(source.segments).find(item => String(item.id) === deletedTarget);
        if (!segment) continue;
        const shotIds = new Set(idsOf(segment.shot_ids).filter(id => !retainedShots.has(id)));
        if (cleanupDeletedClipFromDraft(draft, deletedTarget, previousClips, shotIds)) removedClips = true;
    }
    const moved = structure && syncStructure(source, beforeSegs, afterSegs);
    if (moved || removedClips) {
        const history = new SourceHistory(db.db, owner);
        history.ensureBaseline(row.revision, prior);
        history.recordChanges(prior, source, revision, operationId);
        if (owner.kind === "episode") pruneUnboundClipVideoModels(db, owner.id, source.segments);
    }
    const switched = modes.size && synchronizeDirectorModesFromH3(director, after, owner, modes);
    if (!switched && !moved && !removedClips) return [];
    if (owner.kind === "episode") invalidateEpisodePrompts(db, owner.id, prior, source);
    if (!switched && !removedClips) director.sourceHash = directorHash(source);
    director.executionAuthorized = false;
    for (const artifact of director.artifacts ?? []) {
        if (artifact.status === "ready" && !compilationArtifactFreshness(director, artifact).current) artifact.status = "stale";
    }
    db.db.prepare(`UPDATE ${owner.table} SET revision=?, draft_json=?, updated_at=? WHERE ${owner.column}=?`)
        .run(revision, JSON.stringify(withoutDirectorProjection(draft)), new Date().toISOString(), owner.id);
    return [{ entityId: owner.id, revision }];
}

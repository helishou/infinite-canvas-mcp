import { collaborationError, commandFingerprint, type CanvasCommit } from "../canvas/collaboration.js";
import { effectiveH3Runtime, h3Defaults } from "../canvas/h3-run-input.js";
import { isH3CanvasNode, type CanvasOperation } from "../canvas/project-ops.js";
import type { BackendDatabase, CanvasProject } from "../db.js";
import type { EpisodeProductionService, ProductionRecord } from "./production.js";

const settingKey = (episodeId: string) => `production:episode:${episodeId}:unbound-clip-video-models`;
const modelFields = ["selectedVideoModel", "selectedVideoModelEnabled"];
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown) => typeof value === "string" ? value : "";

function formalTargets(draft: ProductionRecord["draft"]) {
    return new Set(rows(draft.director?.source.segments).map(segment => string(segment.id)).filter(Boolean));
}

function readPending(db: BackendDatabase, episodeId: string) {
    return new Map(Object.entries(record(db.getSetting(settingKey(episodeId)))).flatMap(([id, value]) =>
        typeof value === "string" && value ? [[id, value] as const] : []));
}

function savePending(db: BackendDatabase, episodeId: string, pending: ReadonlyMap<string, string>) {
    if (pending.size) db.setSetting(settingKey(episodeId), Object.fromEntries(pending));
    else db.deleteSetting(settingKey(episodeId));
}

export function pruneUnboundClipVideoModels(db: BackendDatabase, episodeId: string, segments: unknown) {
    const pending = readPending(db, episodeId);
    if (!pending.size) return;
    const ids = new Set(rows(segments).map(segment => string(segment.id)));
    const initialSize = pending.size;
    for (const targetId of pending.keys()) if (!ids.has(targetId)) pending.delete(targetId);
    if (pending.size !== initialSize) savePending(db, episodeId, pending);
}

type Clip = { nodeId: string; segmentId: string; segment: Record<string, unknown>; metadata: Record<string, unknown>; owned: boolean };

function projectedClips(project: CanvasProject | null, episodeId: string) {
    const clips = new Map<string, Clip[]>();
    for (const node of rows(project?.nodes)) {
        if (!isH3CanvasNode(node)) continue;
        const metadata = record(node.metadata);
        if (metadata.productionArchiveLabel) continue;
        const owned = metadata.productionOwnerKind === "episode" && metadata.productionOwnerId === episodeId;
        for (const segment of rows(metadata.segments)) {
            const targetId = string(record(segment.productionClipProjection).targetId);
            const segmentId = string(segment.id), nodeId = string(node.id);
            if (!targetId || !nodeId || !segmentId) continue;
            const candidates = clips.get(targetId) ?? [];
            candidates.push({ nodeId, segmentId, segment, metadata, owned });
            clips.set(targetId, candidates);
        }
    }
    return clips;
}

export function ownedClip(candidates: readonly Clip[]) {
    const owned = candidates.filter(clip => clip.owned);
    return owned.length === 1 ? owned[0] : undefined;
}

function modelOperation(clip: Clip, model: string | null): CanvasOperation | undefined {
    const { nodeId, segmentId, segment } = clip;
    const rawOverrides = Array.isArray(segment.h3ParameterOverrides) ? segment.h3ParameterOverrides.map(String) : [];
    const others = rawOverrides.filter(field => !modelFields.includes(field));
    if (model === null) {
        if (modelFields.every(field => !Object.hasOwn(segment, field)) && others.length === rawOverrides.length) return;
        return { type: "update_h3_segment", nodeId, segmentId, patch: { h3ParameterOverrides: others }, patchDelete: modelFields };
    }
    if (segment.selectedVideoModel === model && segment.selectedVideoModelEnabled === true && modelFields.every(field => rawOverrides.includes(field))) return;
    return { type: "update_h3_segment", nodeId, segmentId,
        patch: { selectedVideoModel: model, selectedVideoModelEnabled: true, h3ParameterOverrides: [...others, ...modelFields] } };
}

/** Layout/compiler application is the only handoff; replay hits the original canvas receipt first.
 * Consume only when an owned physical Clip first appears for the same formal target ID. */
export function handOffUnboundClipVideoModels(db: BackendDatabase, projectId: string, before: CanvasProject, after: CanvasProject): CanvasOperation[] {
    const episode = db.getDramaEpisodeByCanvasId(projectId);
    if (!episode) return [];
    const pending = readPending(db, episode.id);
    if (!pending.size) return [];
    const row = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id = ?").get(episode.id) as { draft_json: string } | undefined;
    if (!row) return [];
    const targets = formalTargets(JSON.parse(row.draft_json));
    const previous = projectedClips(before, episode.id), next = projectedClips(after, episode.id);
    const operations: CanvasOperation[] = [];
    let consumed = false;
    for (const [targetId, model] of pending) {
        const clip = ownedClip(next.get(targetId) ?? []);
        if (!targets.has(targetId) || !clip || ownedClip(previous.get(targetId) ?? [])) continue;
        const operation = modelOperation(clip, model);
        if (operation) operations.push(operation);
        pending.delete(targetId);
        consumed = true;
    }
    if (consumed) savePending(db, episode.id, pending);
    return operations;
}

export function studioClipVideoContext(service: EpisodeProductionService, episodeId: string) {
    const current = service.getForRead(episodeId);
    const db = service.storageDatabase();
    const canvasId = service.episodeInfo(episodeId).canvasId;
    const project = canvasId ? db.getCanvasProject(canvasId) : null;
    return { current, canvasId, project, targets: formalTargets(current.draft), clips: projectedClips(project, episodeId) };
}

export function listStudioClipVideoModels(service: EpisodeProductionService, episodeId: string) {
    const db = service.storageDatabase();
    const { targets, clips } = studioClipVideoContext(service, episodeId);
    const pending = readPending(db, episodeId);
    const defaults = h3Defaults({ get: key => db.getSetting(key) });
    const models: Array<[string, string]> = [], explicit: Array<[string, string]> = [];
    for (const targetId of targets) {
        const candidates = clips.get(targetId) ?? [];
        const clip = ownedClip(candidates);
        if (clip) {
            const { params, sources } = effectiveH3Runtime(clip.segment, {}, clip.metadata, defaults);
            const model = params.selectedVideoModelEnabled === true ? string(params.selectedVideoModel) : "";
            if (model) models.push([targetId, model]);
            if (model && sources.selectedVideoModel === "clip" && sources.selectedVideoModelEnabled === "clip") explicit.push([targetId, model]);
        } else if (!candidates.length) {
            const model = pending.get(targetId);
            if (model) { models.push([targetId, model]); explicit.push([targetId, model]); }
        }
    }
    return { models: Object.fromEntries(models), explicit: Object.fromEntries(explicit) };
}

type Response = { applied: Array<{ segmentId: string; binding: "canvas" | "draft" }>; failures: Array<{ segmentId: string; reason: string }> };
export function saveStudioClipVideoModels(service: EpisodeProductionService, episodeId: string, input: { operationId: string; segmentIds: string[]; model: string | null }): Response {
    const db = service.storageDatabase();
    const operationId = `studio-clip-video-models:${encodeURIComponent(episodeId)}:${input.operationId}`;
    const scope = "studio-clip-video-models", requestHash = commandFingerprint({ segmentIds: input.segmentIds, model: input.model });
    const commits: CanvasCommit[] = [];
    db.db.exec("BEGIN IMMEDIATE");
    let result: Response;
    try {
        if (db.getOperationReceiptHash(operationId, scope) !== null) {
            const replay = db.getOperationReceipt(operationId, scope, requestHash);
            if (!replay) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同的段模型设置");
            db.db.exec("COMMIT");
            return replay as Response;
        }
        const { current, canvasId, project, targets, clips } = studioClipVideoContext(service, episodeId);
        service.assertSingleSourceStorageReady(current);
        if (current.archivedAt) throw collaborationError("PRODUCTION_ARCHIVED", "该分集已归档，不能设置视频模型");
        const pending = readPending(db, episodeId);
        let pendingChanged = false;
        const operations: CanvasOperation[] = [];
        result = { applied: [], failures: [] };
        for (const segmentId of new Set(input.segmentIds)) {
            if (!targets.has(segmentId)) {
                result.failures.push({ segmentId, reason: "该段不在当前分集的正式制作稿中" });
                continue;
            }
            const candidates = clips.get(segmentId) ?? [];
            const clip = ownedClip(candidates);
            if (!clip && candidates.length) {
                result.failures.push({ segmentId, reason: "H3 绑定不唯一或不属于当前分集，未修改" });
                continue;
            }
            if(clip?.segment.archived===true){result.failures.push({segmentId,reason:"段已归档，请先取消归档"});continue;}
            if (clip || input.model === null) pendingChanged = pending.delete(segmentId) || pendingChanged;
            else if (pending.get(segmentId) !== input.model) { pending.set(segmentId, input.model); pendingChanged = true; }
            if (clip) {
                const operation = modelOperation(clip, input.model);
                if (operation) operations.push(operation);
            }
            result.applied.push({ segmentId, binding: clip ? "canvas" : "draft" });
        }
        if (operations.length && canvasId && project) db.applyCanvasProjectOperations(canvasId, Number(project.revision || 0), operations, {
            operationId: `${operationId}:canvas`, withinTransaction: true, strictRevision: true, deferredCommits: commits,
            source: { kind: "user", clientId: "production:studio-video-models", label: "设置制作段视频模型" },
        });
        if (pendingChanged) savePending(db, episodeId, pending);
        db.putOperationReceipt(operationId, scope, requestHash, result);
        db.db.exec("COMMIT");
    } catch (error) { db.db.exec("ROLLBACK"); throw error; }
    commits.forEach(commit => db.notifyCanvasCommit(commit));
    return result;
}

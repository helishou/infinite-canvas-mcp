import { DatabaseSync } from "node:sqlite";
import { readRawProject } from "../stores/canvas-project-storage.js";
import { rows as clipRows } from "../drama/clip-storyboard.js";
import { buildDirectorSourceCandidate } from "../drama/director-source-candidate.js";
import { record } from "../drama/production-edit/contract.js";
import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import {
    classifyDirectorStorageRow,
    compareStoredMirror,
    directorMirrorFields,
    inspectionViewOf,
    parseStoredSnapshot,
    singleSourceStorageBlockers,
    type DirectorSourceV2Failure,
    type DirectorStorageAction,
    type DirectorStorageDisposition,
    type DirectorStorageFormat,
    type MirrorDifference,
    type SegmentAssociation,
    type SingleSourceLookup,
} from "../drama/director-storage-inspection.js";

export type DirectorSourceStorageOwnerReport = {
    kind: "episode" | "canvas";
    id: string;
    revision: number;
    canvasId: string | null;
    canvasRevision: number | null;
    format: DirectorStorageFormat;
    action: DirectorStorageAction;
    disposition: DirectorStorageDisposition;
    migratable: boolean;
    blockers: string[];
    draftMirrorFields: string[];
    publishedMirrorFields: string[];
    candidate?: { available: boolean; blockers: string[] };
    draftSourceFailures?: DirectorSourceV2Failure[];
    publishedFormatStatus?: "legacy-maintenance-required";
    segmentAssociations?: SegmentAssociation[];
    diff: {
        dropDraftMirrorFields: string[];
        dropPublishedMirrorFields: string[];
        sourceContentChanged: false;
        historicalVersionSnapshotsRewritten: 0;
        differences: MirrorDifference[];
    };
};

export type DirectorSourceStorageReport = {
    ok: true;
    dryRun: true;
    dbPath: string;
    schemaVersion: number;
    summary: {
        owners: number;
        unified: number;
        mixedReady: number;
        mixedBlocked: number;
        legacy: number;
        noDirector: number;
        unreadable: number;
        migratableNow: number;
        needsPreparedV2Source: number;
        historicalVersionSnapshotsRewritten: 0;
    };
    owners: DirectorSourceStorageOwnerReport[];
};

const parseJsonObject = (value: unknown): Record<string, any> => {
    try {
        const parsed = JSON.parse(String(value ?? "{}"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, any> : {};
    } catch { return {}; }
};

/** Same ownership resolution as taskFromRow: projectId/nodeId/segmentId come from input/params/binding JSON. */
function taskLookup(db: DatabaseSync, taskId: string): Record<string, any> | null {
    const row = db.prepare("SELECT id, status, input_json, params_json FROM tasks WHERE id = ?").get(taskId) as Record<string, any> | undefined;
    if (!row) return null;
    const input = parseJsonObject(row.input_json), params = parseJsonObject(row.params_json);
    const inputParams = input.params && typeof input.params === "object" && !Array.isArray(input.params) ? input.params : {};
    const binding = params.canvasBinding && typeof params.canvasBinding === "object" && !Array.isArray(params.canvasBinding) ? params.canvasBinding : {};
    return {
        id: String(row.id), status: String(row.status),
        projectId: String(input.projectId || params.projectId || binding.projectId || "") || undefined,
        nodeId: String(input.nodeId || inputParams.nodeId || params.nodeId || binding.nodeId || "") || undefined,
        segmentId: String(input.segmentId || inputParams.segmentId || params.segmentId || binding.segmentId || "") || undefined,
    };
}

function generationLogLookup(db: DatabaseSync, logId: string): Record<string, any> | null {
    const row = db.prepare("SELECT id, status, project_id, node_id, segment_id, runtime_task_id FROM generation_logs WHERE id = ?").get(logId) as Record<string, any> | undefined;
    if (!row) return null;
    return {
        id: String(row.id), status: String(row.status), projectId: String(row.project_id),
        nodeId: row.node_id ? String(row.node_id) : undefined,
        segmentId: row.segment_id ? String(row.segment_id) : undefined,
        runtimeTaskId: row.runtime_task_id ? String(row.runtime_task_id) : undefined,
    };
}

/**
 * Read-only rehearsal + diff report over every stored production owner.
 * Uses the exact same classification and blocker functions as the backend service,
 * so "ready / blocked / needs prepared source" cannot drift from the real write gate.
 * Never writes: only SELECT statements on a readOnly SQLite connection.
 */
export function readDirectorSourceCandidate(file: string, kind: "episode" | "canvas", id: string) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const statement = kind === "episode" ? "SELECT draft_json FROM episode_productions WHERE episode_id=?"
            : "SELECT draft_json FROM canvas_productions WHERE project_id=?";
        const stored = db.prepare(statement).get(id);
        if (!stored) throw new Error("制作稿不存在");
        return buildDirectorSourceCandidate(record(record(JSON.parse(String(stored.draft_json))).director).source);
    } finally { db.close(); }
}

export function buildDirectorSourceStorageReport(file: string): DirectorSourceStorageReport {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const schemaVersion = Number((db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as any)?.version || 0);
        const canvases = new Map<string, Record<string, any> | null>();
        const projectOf = (canvasId: string | null) => {
            if (!canvasId) return null;
            if (!canvases.has(canvasId)) canvases.set(canvasId, readRawProject(db, canvasId));
            return canvases.get(canvasId) || null;
        };
        const owners: DirectorSourceStorageOwnerReport[] = [];
        let noDirector = 0, unreadable = 0;
        for (const [kind, table, key] of [["episode", "episode_productions", "episode_id"], ["canvas", "canvas_productions", "project_id"]] as const) {
            const rows = (kind === "episode"
                ? db.prepare(`SELECT p.${key} AS id, p.revision, p.draft_json, p.published_json, e.canvas_id AS canvas_id FROM ${table} p LEFT JOIN drama_episodes e ON e.id=p.episode_id`).all()
                : db.prepare(`SELECT ${key} AS id, revision, draft_json, published_json, ${key} AS canvas_id FROM ${table}`).all()) as Array<Record<string, any>>;
            for (const row of rows) {
                let draftRaw: unknown, publishedRaw: unknown;
                try { draftRaw = JSON.parse(row.draft_json || "{}"); } catch { unreadable++; continue; }
                if (!record(draftRaw).director) { noDirector++; continue; }
                let badPublished = false;
                try {
                    publishedRaw = row.published_json == null ? null : JSON.parse(row.published_json);
                    badPublished = row.published_json != null && (!publishedRaw || typeof publishedRaw !== "object"
                        || Array.isArray(publishedRaw) || Boolean(parseStoredSnapshot(publishedRaw).error));
                } catch { publishedRaw = null; badPublished = true; }
                if (badPublished) unreadable++;
                const classification = classifyDirectorStorageRow(draftRaw, publishedRaw);
                const ownerId = String(row.id), canvasId = row.canvas_id ? String(row.canvas_id) : null;
                const blockers: string[] = [];
                const differences: MirrorDifference[] = [];
                const project = projectOf(canvasId);
                const draftSource = record(record(draftRaw).director).source;
                const candidate = classification.format === "legacy" ? buildDirectorSourceCandidate(draftSource) : null;
                const sourceSegments = record(draftSource).segments;
                const segmentAssociations = classification.format === "unified" || classification.format === "mixed"
                    ? (Array.isArray(sourceSegments) ? sourceSegments : []).map((segment: any) => resolveAssociation(kind, ownerId, project, String(segment?.id || "")))
                    : undefined;

                let disposition: DirectorStorageDisposition;
                if (classification.format === "none") disposition = "no_director";
                else if (classification.format === "legacy") {
                    disposition = "needs_prepared_v2_source";
                    for (const failure of classification.draftSourceFailures) {
                        blockers.push(`${failure.field}: expected ${failure.expected}, got ${JSON.stringify(failure.actual)}`);
                    }
                } else if (classification.format === "unified") disposition = "already_unified";
                else {
                    const inspect = inspectMixedRow(db, kind, ownerId, canvasId, project, draftRaw, publishedRaw, classification);
                    blockers.push(...inspect.blockers);
                    differences.push(...inspect.differences);
                    disposition = blockers.length ? "blocked" : "ready_to_dedupe";
                }

                if (badPublished) blockers.push("PUBLISHED_SNAPSHOT_UNREADABLE: 发布稿存在但无法读取，保留原始内容");
                if (canvasId && !project) blockers.push("DIRECTOR_MIGRATION_CANVAS_MISSING: 关联画布不存在");
                if (badPublished || (canvasId && !project)) disposition = "blocked";
                owners.push({
                    kind, id: ownerId, revision: Number(row.revision), canvasId, canvasRevision: project ? Number(project.revision) : null,
                    format: classification.format, action: classification.action, disposition,
                    migratable: disposition === "ready_to_dedupe",
                    blockers,
                    ...(candidate ? { candidate: { available: Boolean(candidate.source) && disposition !== "blocked", blockers: candidate.blockers } } : {}),
                    draftMirrorFields: classification.draftMirrorFields,
                    publishedMirrorFields: classification.publishedMirrorFields,
                    ...(classification.draftSourceFailures.length ? { draftSourceFailures: classification.draftSourceFailures } : {}),
                    ...(classification.publishedFormatStatus ? { publishedFormatStatus: classification.publishedFormatStatus } : {}),
                    ...(segmentAssociations ? { segmentAssociations } : {}),
                    diff: {
                        dropDraftMirrorFields: classification.format === "mixed" ? classification.draftMirrorFields : [],
                        dropPublishedMirrorFields: classification.format === "mixed" ? classification.publishedMirrorFields : [],
                        sourceContentChanged: false,
                        historicalVersionSnapshotsRewritten: 0,
                        differences,
                    },
                });
            }
        }
        const count = (predicate: (owner: DirectorSourceStorageOwnerReport) => boolean) => owners.filter(predicate).length;
        const summary = {
            owners: owners.length,
            unified: count(owner => owner.disposition === "already_unified"),
            mixedReady: count(owner => owner.disposition === "ready_to_dedupe"),
            mixedBlocked: count(owner => owner.format === "mixed" && owner.disposition === "blocked"),
            legacy: count(owner => owner.format === "legacy"),
            noDirector, unreadable,
            migratableNow: count(owner => owner.migratable),
            needsPreparedV2Source: count(owner => owner.disposition === "needs_prepared_v2_source"),
            historicalVersionSnapshotsRewritten: 0 as const,
        };
        return { ok: true, dryRun: true, dbPath: file, schemaVersion, summary, owners };
    } finally { db.close(); }
}

function resolveAssociation(kind: string, ownerId: string, project: Record<string, any> | null, targetId: string): SegmentAssociation {
    const matches: Array<{ nodeId: string; segmentId: string }> = [];
    for (const node of ((project?.nodes as Array<Record<string, any>> | undefined) || [])) {
        const metadata = record(node.metadata);
        if (String(metadata.productionOwnerKind || "") !== kind || String(metadata.productionOwnerId || "") !== ownerId) continue;
        for (const segment of clipRows(metadata.segments)) if (String(record(segment.productionClipProjection).targetId || "") === targetId) {
            matches.push({ nodeId: String(node.id || ""), segmentId: String(segment.id || "") });
        }
    }
    return { targetId, status: matches.length === 1 ? "resolved" : matches.length ? "ambiguous" : "missing", matches };
}

function inspectMixedRow(db: DatabaseSync, kind: string, ownerId: string, canvasId: string | null, project: Record<string, any> | null,
    draftRaw: unknown, publishedRaw: unknown, classification: ReturnType<typeof classifyDirectorStorageRow>) {
    const blockers: string[] = [];
    const differences: MirrorDifference[] = [];
    const draftParsed = parseStoredSnapshot(draftRaw);
    const publishedParsed = parseStoredSnapshot(publishedRaw);
    if (draftParsed.error) blockers.push(`draft: stored snapshot is unreadable (${draftParsed.error})`);
    if (publishedParsed.error) blockers.push(`published: stored snapshot is unreadable (${publishedParsed.error})`);
    if (!draftParsed.value || publishedParsed.error) return { blockers, differences };

    const lookup: SingleSourceLookup = {
        resolveSegment: targetId => resolveAssociation(kind, ownerId, project, targetId),
        getCanvasNode: (_projectId, nodeId) => ((project?.nodes as Array<Record<string, any>> | undefined) || []).find(node => String(node.id || "") === nodeId),
        getTask: taskId => taskLookup(db, taskId),
        getGenerationLog: logId => generationLogLookup(db, logId),
    };
    blockers.push(...singleSourceStorageBlockers({
        episodeId: ownerId, canvasId,
        draft: inspectionViewOf(draftRaw, draftParsed.value),
        published: publishedParsed.value ? inspectionViewOf(publishedRaw, publishedParsed.value) : null,
        lookup,
    }));

    // Field-level diff only for sides that still store a legacy mirror.
    if (classification.draftMirrorFields.length) {
        const storedDraft = parseStoredSnapshot(draftRaw).value;
        if (storedDraft) differences.push(...compareStoredMirror("draft", storedDraft).differences);
    }
    const publishedRawRow = record(publishedRaw);
    if (classification.publishedMirrorFields.length && publishedRawRow.director && isSubjectPromptAssembly(record(record(publishedRawRow.director).source))) {
        const storedPublished = parseStoredSnapshot(publishedRaw).value;
        if (storedPublished) differences.push(...compareStoredMirror("published", storedPublished).differences);
    }
    return { blockers, differences };
}

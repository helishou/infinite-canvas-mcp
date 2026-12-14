import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { DATABASE_SCHEMA_VERSION } from "../database-upgrade.js";
import { createDatabaseSnapshot, pruneDatabaseSnapshots } from "../database-snapshots.js";
import { collaborationError } from "./collaboration.js";
import { stripCanvasLocalViewState } from "./operation-authority.js";
import { applyCanvasProjectOperations } from "./project-ops.js";
import { decodeStoredJson, type StoredJson } from "../json-storage.js";
import { iterateRawProjects } from "../stores/canvas-project-storage.js";

export function reconstructCanvasHistory(db: DatabaseSync, id: string, revision: number) {
    const checkpoint = db.prepare("SELECT revision, data_json FROM canvas_collaboration_checkpoints WHERE project_id = ?").get(id) as { revision: number; data_json: string } | undefined;
    if (!checkpoint || checkpoint.revision > revision) throw collaborationError("RECEIPT_UNAVAILABLE", "旧请求没有可恢复的历史快照");
    // The checkpoint and operations are decoded afresh for each recovery.
    // No caller shares this graph, so strip local view fields on both sides
    // of replay without duplicating the full snapshot at each boundary.
    const project = stripCanvasLocalViewState(JSON.parse(checkpoint.data_json) as Record<string, unknown>, { clone: false });
    const rows = db.prepare("SELECT base_revision, revision, operations_json, created_at FROM canvas_operation_batches WHERE project_id = ? AND revision > ? AND revision <= ? ORDER BY revision").all(id, checkpoint.revision, revision) as Array<{ base_revision: number; revision: number; operations_json: StoredJson; created_at: string }>;
    if (rows.length !== revision - checkpoint.revision || rows.some((row, index) => row.base_revision !== checkpoint.revision + index || row.revision !== checkpoint.revision + index + 1)) {
        throw collaborationError("RECEIPT_UNAVAILABLE", "操作历史不连续，不能还原旧请求回执");
    }
    for (const row of rows) {
        applyCanvasProjectOperations(project, decodeStoredJson(row.operations_json), { committedReplay: true });
        project.revision = row.revision;
        project.updatedAt = row.created_at;
    }
    return stripCanvasLocalViewState(project, { clone: false });
}

export type CanvasHistoryPrunePlan = {
    projectId: string;
    currentRevision: number;
    checkpointRevision: number;
    throughRevision: number;
    batchCount: number;
    blockedReason?: string;
};

/** Read-only, including on older databases: never migrate as a side effect of a preview. */
export function previewCanvasHistoryPrune(db: DatabaseSync, cutoff: string): CanvasHistoryPrunePlan[] {
    if (!Number.isFinite(Date.parse(cutoff))) throw new Error("Invalid history cutoff");
    const version = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version;
    if (version !== DATABASE_SCHEMA_VERSION) throw new Error(`History maintenance requires schema ${DATABASE_SCHEMA_VERSION}; upgrade with the matching Backend first`);
    const plans: CanvasHistoryPrunePlan[] = [];
    for (const project of iterateRawProjects(db)) {
        const id = String(project.id), dataJson = JSON.stringify(project);
        const plan: CanvasHistoryPrunePlan = { projectId: id, currentRevision: 0, checkpointRevision: 0, throughRevision: 0, batchCount: 0 };
        try {
            const current = stripCanvasLocalViewState(JSON.parse(dataJson) as Record<string, unknown>);
            plan.currentRevision = Number(current.revision || 0);
            const checkpoint = db.prepare("SELECT revision FROM canvas_collaboration_checkpoints WHERE project_id = ?").get(id);
            if (!checkpoint) throw new Error("Missing history checkpoint");
            plan.checkpointRevision = plan.throughRevision = Number(checkpoint.revision);
            const rows = db.prepare("SELECT b.revision, b.created_at, r.operation_id AS receiptId FROM canvas_operation_batches b LEFT JOIN canvas_command_receipts r ON r.operation_id = b.operation_id AND r.project_id = b.project_id AND r.committed_revision = b.revision WHERE b.project_id = ? ORDER BY b.revision").all(id) as Array<{ revision: number; created_at: string; receiptId: string | null }>;
            if (rows.some((row) => row.revision <= plan.checkpointRevision || !row.receiptId || !Number.isFinite(Date.parse(row.created_at)))) throw new Error("Invalid batch boundary, date or missing receipt");
            // Validate the entire retained chain, not only the rows being deleted.
            if (!isDeepStrictEqual(reconstructCanvasHistory(db, id, plan.currentRevision), current)) throw new Error("History replay does not match the current project");
            if (rows.some((row) => row.revision > plan.currentRevision)) throw new Error("History contains a future revision");
            for (const row of rows) {
                if (Date.parse(row.created_at) >= Date.parse(cutoff)) break;
                plan.throughRevision = row.revision;
                plan.batchCount++;
            }
        } catch (error) {
            plan.blockedReason = error instanceof Error ? error.message : String(error);
            plan.batchCount = 0;
        }
        plans.push(plan);
    }
    return plans;
}

export function applyCanvasHistoryPrune(db: DatabaseSync, file: string, cutoff: string) {
    const preview = previewCanvasHistoryPrune(db, cutoff);
    if (preview.some((plan) => plan.blockedReason)) throw new Error("History validation failed; no batches were deleted");
    if (!preview.some((plan) => plan.batchCount)) return { plans: preview, removed: 0, backupFile: null };
    const backupFile = createDatabaseSnapshot(db, file, "before-batch-prune");
    const copy = new DatabaseSync(backupFile, { readOnly: true });
    try {
        if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || copy.prepare("PRAGMA foreign_key_check").all().length) throw new Error("History backup failed validation");
    } finally { copy.close(); }
    pruneDatabaseSnapshots(file, "before-batch-prune");
    db.exec("BEGIN IMMEDIATE");
    try {
        const plans = previewCanvasHistoryPrune(db, cutoff);
        if (!isDeepStrictEqual(plans, preview)) throw new Error("History changed during backup; rerun maintenance against the new state");
        let removed = 0;
        for (const plan of plans) {
            if (!plan.batchCount) continue;
            const project = reconstructCanvasHistory(db, plan.projectId, plan.throughRevision);
            db.prepare("UPDATE canvas_collaboration_checkpoints SET revision = ?, data_json = ? WHERE project_id = ?").run(plan.throughRevision, JSON.stringify(project), plan.projectId);
            removed += Number(db.prepare("DELETE FROM canvas_operation_batches WHERE project_id = ? AND revision <= ?").run(plan.projectId, plan.throughRevision).changes);
        }
        if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("History pruning failed foreign-key validation");
        db.exec("COMMIT");
        return { plans, removed, backupFile };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
}

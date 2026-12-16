import type { DatabaseSync } from "node:sqlite";

export type ClipReceiptScope = { projectId: string; nodeId?: string; segmentId: string; taskId?: string };

/** Scope first, before ordering: a parent may have a distinct receipt per Clip. */
export function latestClipVideoReceiptId(db: DatabaseSync, scope: ClipReceiptScope, order: "attempt" | "started" = "started"): string | undefined {
    if (!scope.projectId || !scope.segmentId) return;
    const taskFilter = scope.taskId
        ? `AND (l.runtime_task_id=? OR EXISTS (
            SELECT 1 FROM tasks child WHERE child.id=l.runtime_task_id
            AND CASE WHEN json_valid(stored_json_text(child.params_json))
                THEN json_extract(stored_json_text(child.params_json), '$.parentTaskId') END=?))`
        : "";
    const sort = order === "attempt" ? "l.created_at DESC, l.rowid DESC" : "l.started_at DESC, l.created_at DESC, l.id DESC";
    const row = db.prepare(
        `SELECT l.id FROM generation_logs l
         WHERE l.project_id=? AND l.segment_id=? AND (? IS NULL OR l.node_id=?)
           AND l.platform NOT IN ('canvas-text','canvas-browser-script','canvas-image','canvas-audio') ${taskFilter}
         ORDER BY ${sort} LIMIT 1`,
    ).get(scope.projectId, scope.segmentId, scope.nodeId || null, scope.nodeId || null,
        ...(scope.taskId ? [scope.taskId, scope.taskId] : [])) as { id: string } | undefined;
    return row?.id;
}

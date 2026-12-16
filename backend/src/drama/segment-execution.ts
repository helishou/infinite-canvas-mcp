import type { BackendDatabase } from "../db.js";
import { isH3CanvasNode } from "../canvas/project-ops.js";
import { storedJsonText } from "../json-storage.js";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";
const active = new Set(["queued", "running", "awaiting_confirmation"]);
function parsed(value: unknown): unknown {
    try { return JSON.parse(storedJsonText(value)); } catch { return undefined; }
}

export type SegmentExecutionOwner = { kind: "episode" | "canvas"; id: string };
export type SegmentExecutionTarget = { targetId: string; nodeId: string; segmentId: string; taskId: string; parentTaskId: string; nodeTaskId: string };
export type SegmentExecution = { taskId: string; parentTaskId?: string; runId?: string; status?: string; waitReason?: string; error?: string };

/** The production owner and archive gate apply before resolving task or receipt identity. */
export function isOwnedH3ExecutionNode(node: Record<string, unknown>, owner: SegmentExecutionOwner): boolean {
    if (!isH3CanvasNode(node)) return false;
    const metadata = object(node.metadata);
    return !metadata.productionArchiveLabel && (!metadata.productionOwnerKind || metadata.productionOwnerKind === owner.kind)
        && (!metadata.productionOwnerId || metadata.productionOwnerId === owner.id);
}

/** Resolve the Clip and its execution identity together: a later copy cannot supply
 * the prompt, references or media for another Clip's live task. Bare physical IDs
 * are only for legacy canvas summaries without a formal source. */
export function segmentExecutionIndex(nodes: unknown, owner: SegmentExecutionOwner,
    options: { targetIds?: ReadonlySet<string>; allowUnprojected?: boolean } = {}) {
    const byTarget = new Map<string, SegmentExecutionTarget & { clip: Record<string, unknown> }>();
    const ambiguous = new Set<string>();
    for (const node of rows(nodes)) {
        if (!isOwnedH3ExecutionNode(node, owner)) continue;
        const metadata = object(node.metadata), nodeId = str(node.id);
        if (!nodeId) continue;
        for (const clip of rows(metadata.segments)) {
            const segmentId = str(clip.id);
            const targetId = str(object(clip.productionClipProjection).targetId) || (options.allowUnprojected ? segmentId : "");
            if (!targetId || !segmentId || ambiguous.has(targetId) || (options.targetIds && !options.targetIds.has(targetId))) continue;
            if (byTarget.has(targetId)) { byTarget.delete(targetId); ambiguous.add(targetId); continue; }
            byTarget.set(targetId, { targetId, nodeId, segmentId, clip, taskId: str(clip.runtimeTaskId) || str(clip.runtimeRunId),
                parentTaskId: str(clip.parentTaskId), nodeTaskId: str(metadata.runtimeTaskId) });
        }
    }
    return { byTarget, ambiguous };
}

export function segmentExecutionTargets(nodes: unknown, owner: SegmentExecutionOwner,
    options?: Parameters<typeof segmentExecutionIndex>[2]) {
    return segmentExecutionIndex(nodes, owner, options).byTarget;
}

type Task = { id: string; kind: string; status: string; error: string | null; node_id: string | null; segment_id: string | null; params_json: unknown; result_json: unknown };
type RunBinding = { taskId: string; runId?: string; target: SegmentExecutionTarget };
const scopedKey = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);

/** Run tables prove submission/ownership only. Status and slot reasons still
 * come from the exact task; a receipt's status copy is not a live executor. */
function submittedTasks(db: BackendDatabase, owner: SegmentExecutionOwner, projectId: string, targets: ReadonlyMap<string, SegmentExecutionTarget>): RunBinding[] {
    const result: RunBinding[] = [];
    const ownerColumn = owner.kind === "canvas" ? "project_id" : "episode_id";
    const runRows = db.db.prepare(
        `SELECT run_id, submitted_json FROM ${owner.kind}_production_batches
         WHERE ${ownerColumn}=? AND status IN ('pending','running','paused','awaiting_review')
         UNION ALL SELECT NULL, submitted_json FROM ${owner.kind}_production_runs
         WHERE ${ownerColumn}=? AND status IN ('pending','running','paused','awaiting_review')`,
    ).all(owner.id, owner.id) as Array<{ run_id: string | null; submitted_json: string }>;
    for (const run of runRows) {
        for (const item of rows(parsed(run.submitted_json))) {
            const target = targets.get(str(item.id).replace(/^segment:/, "")), taskId = str(item.taskId);
            if (item.kind !== "h3" || !taskId || !target || item.projectId !== projectId
                || item.nodeId !== target.nodeId || item.segmentId !== target.segmentId) continue;
            result.push({ taskId, target, ...(run.run_id ? { runId: run.run_id } : {}) });
        }
    }
    const native = db.db.prepare(
        `SELECT task_id, node_id, targets_json FROM production_task_bindings
         WHERE owner_kind=? AND owner_id=? AND project_id=? AND target_kind='segment' AND status='submitted'`,
    ).all(owner.kind, owner.id, projectId) as Array<{ task_id: string; node_id: string; targets_json: string }>;
    for (const receipt of native) for (const item of rows(parsed(receipt.targets_json))) {
        const target = targets.get(str(item.targetId));
        if (target?.nodeId === receipt.node_id && target.segmentId === item.segmentId) result.push({ taskId: receipt.task_id, target });
    }
    return result;
}

/**
 * One read model for HTTP and Studio queue. Canvas holds attachment identity,
 * Backend tasks hold live execution and wait, run receipts prove membership.
 * The compatibility log path is only for a still-queued exact historical task
 * with no task-side wait field, never for a cleared/missing/terminal task.
 */
export function readSegmentExecutions(db: BackendDatabase, productionOwner: SegmentExecutionOwner, projectId: string,
    targets: ReadonlyMap<string, SegmentExecutionTarget>): Map<string, SegmentExecution> {
    const output = new Map<string, SegmentExecution>();
    if (!targets.size) return output;
    const submissions = submittedTasks(db, productionOwner, projectId, targets);
    const receiptsByTarget = new Map<string, RunBinding[]>();
    for (const row of submissions) {
        const group = receiptsByTarget.get(row.target.targetId) ?? [];
        group.push(row);
        receiptsByTarget.set(row.target.targetId, group);
    }
    const ids = new Set(submissions.map(row => row.taskId));
    for (const target of targets.values()) for (const id of [target.taskId, target.parentTaskId, target.nodeTaskId]) if (id) ids.add(id);
    if (!ids.size) return output;
    const tasks = db.db.prepare(
        `SELECT t.id, t.kind, t.status, t.error, t.node_id, t.segment_id, t.params_json, t.result_json
         FROM json_each(?) ids JOIN tasks t ON t.id=ids.value WHERE t.project_id=?`,
    ).all(JSON.stringify([...ids]), projectId) as Task[];
    const byId = new Map(tasks.map(task => [task.id, task]));
    const parentPlans = new Map<string, Set<string>>();
    const taskParams = new Map<string, Record<string, unknown>>();
    const paramsOf = (task: Task) => {
        if (!taskParams.has(task.id)) taskParams.set(task.id, object(parsed(task.params_json)));
        return taskParams.get(task.id)!;
    };
    const isParentFor = (task: Task | undefined, target: SegmentExecutionTarget): task is Task => {
        if (task?.kind !== "canvas-h3-run") return false;
        if (!parentPlans.has(task.id)) {
            let plans = object(parsed(task.result_json)).plans;
            if (!Array.isArray(plans)) {
                const row = db.db.prepare("SELECT input_json FROM tasks WHERE id=?").get(task.id) as { input_json?: unknown } | undefined;
                plans = object(object(parsed(row?.input_json)).runPlan).plans;
            }
            parentPlans.set(task.id, new Set(rows(plans).map(plan => scopedKey(str(plan.nodeId), str(plan.segmentId)))));
        }
        return parentPlans.get(task.id)!.has(scopedKey(target.nodeId, target.segmentId));
    };
    const legacyWait = (taskId: string, target: SegmentExecutionTarget) => {
        const row = db.db.prepare(
            `SELECT status, params_json FROM generation_logs WHERE project_id=? AND node_id=? AND segment_id=?
             AND runtime_task_id=? ORDER BY started_at DESC, created_at DESC, id DESC LIMIT 1`,
        ).get(projectId, target.nodeId, target.segmentId, taskId) as { status: string; params_json: unknown } | undefined;
        return row && (row.status === "queued" || row.status === "running") ? str(object(parsed(row.params_json)).waitReason).trim() : "";
    };
    for (const target of targets.values()) {
        const direct = byId.get(target.taskId), parent = byId.get(target.parentTaskId);
        const directParent = isParentFor(direct, target) ? direct : undefined;
        const boundParent = isParentFor(parent, target) ? parent : undefined;
        const boundChild = direct && direct.kind !== "canvas-h3-run" && direct.node_id === target.nodeId && direct.segment_id === target.segmentId
            && (direct.kind === "canvas-video" || !!boundParent)
            && (!target.parentTaskId || (boundParent && paramsOf(direct).parentTaskId === boundParent.id)) ? direct : undefined;
        const receipts = receiptsByTarget.get(target.targetId) ?? [];
        // Node-level ownership describes the whole run, not the execution cursor.
        // Use it (or the exact receipt) for queued parents only, never to make
        // every sibling look running while one of the plans holds the cursor.
        const nodeParent = byId.get(target.nodeTaskId);
        const candidates = new Map<string, Task>();
        if (nodeParent?.status === "queued" && isParentFor(nodeParent, target)) candidates.set(nodeParent.id, nodeParent);
        for (const row of receipts) {
            const task = byId.get(row.taskId);
            if (task?.status === "queued" && isParentFor(task, target)) candidates.set(task.id, task);
        }
        const queuedParent = !target.taskId && !target.parentTaskId && candidates.size === 1 ? candidates.values().next().value : undefined;
        const owner = boundParent ?? directParent ?? queuedParent;
        // After cancellation, a late child must not resurrect this generation.
        const task = owner && !active.has(owner.status) ? owner : boundChild ?? owner;
        if (!task) continue;
        const waits = paramsOf(task);
        const wait = active.has(task.status) && task.status !== "awaiting_confirmation"
            ? (Object.hasOwn(waits, "waitReason") ? str(waits.waitReason).trim() : task.status === "queued" ? legacyWait(task.id, target) : "") : "";
        const ownerId = owner?.id ?? task.id;
        const runIds = new Set(receipts.flatMap(row => row.runId && row.taskId === ownerId ? [row.runId] : []));
        output.set(target.targetId, {
            taskId: task.id, ...(owner ? { parentTaskId: owner.id } : {}), ...(runIds.size === 1 ? { runId: [...runIds][0] } : {}),
            // A child may finish before its parent archives the Clip. Parent
            // activity still governs until the owned run itself has terminated.
            status: wait ? "queued" : task.status === "succeeded" && owner && active.has(owner.status) ? owner.status : task.status,
            ...(wait ? { waitReason: wait } : {}),
            ...(task.status === "failed" && task.error ? { error: task.error } : {}),
        });
    }
    return output;
}

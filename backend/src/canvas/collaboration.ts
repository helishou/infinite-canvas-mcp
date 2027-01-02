import { createHash } from "node:crypto";
import type { CanvasOperation, CanvasOperationResult } from "./project-ops.js";
import type { AssetNode } from "@basketikun/canvas-agent/shared-asset-reference";

export type CanvasCommandContext = {
    /** 仅限进程内任务执行器传入；HTTP/MCP 入参不得透传此权限。 */
    runtimeWrite?: boolean;
    /** Explicit formal boundary edit only; never supplied by HTTP/MCP. */
    archivedBoundaryEdit?: boolean;
    /** Internal completion receipt only. Dispatchers publish success after canvas writeback. */
    /** Trusted in-process canonical media version ledger insert; shares the exact source edit receipt/rollback. */
    persistSharedMediaVersion?: (sourceRevision:number)=>void;
    imageCompletion?: { taskId: string; nodeId: string; storageKey: string };
    /** Trusted production commands may include canvas ops in their outer transaction. Never accept from HTTP/MCP. */
    withinTransaction?: boolean;
    deferredCommits?: CanvasCommit[];
    /** Trusted propagation baseline, so derived character references see the actual before/after. */
    referenceSourceBefore?: { sourceProjectId: string; sourceNodeId: string; node: AssetNode };
    /** Trusted source projection only: exact authored picture bindings never follow library covers. */
    protectedPictureBindingIds?: readonly string[];
    /** Avoid a duplicate revision on the canvas whose edit was redirected to a shared source. */
    originatingProjectId?: string;
    operationId?: string;
    source?: Record<string, unknown>;
    /** 与旧 expectedRevision 的整图 CAS 分离：新协议按写入字段检查并发。 */
    baseRevision?: number;
    /** A frozen MCP plan was validated against exactly expectedRevision. Ordinary edits still merge. */
    strictRevision?: boolean;
    /** Backend-frozen external MCP intent bound to this ops transaction. */
    mcpCommand?: { tool: string; targetId: string; request: unknown };
};

export type CanvasCommit = {
    deletedAssetIds?: string[];
    productionUpdates?: Array<{ entityId: string; revision: number; reason?: "shared_asset_sync" }>;
    /** 主画布写已提交，但 COMMIT 后的共享派生同步失败：接口必须显式暴露，不能吞掉。 */
    derivedSyncError?: string;
    projectId: string;
    operationId: string;
    baseRevision: number;
    revision: number;
    operations: CanvasOperation[];
    operationResults: CanvasOperationResult[];
    source: Record<string, unknown>;
    updatedAt: string;
};

/** Every successful add starts a new lifecycle, even if the stable ID was reused. */
export function addedNodeIds(commits: CanvasCommit[]) {
    const added = new Set<string>();
    for (const commit of commits) for (const op of commit.operations) {
        if (op.type === "add_node") added.add(String(op.id));
    }
    return added;
}

export function clipRecreated(commits: CanvasCommit[], nodeId: string, segmentId: string) {
    let removed = false;
    for (const commit of commits) for (const op of commit.operations) {
        if (op.nodeId !== nodeId) continue;
        if (op.type === "delete_h3_segment" && op.segmentId === segmentId) removed = true;
        if (op.type === "add_h3_segment" && String((op.segment as Record<string, unknown>)?.id) === segmentId) return true;
        if (op.type === "replace_h3_segments") {
            const present = Array.isArray(op.segments) && op.segments.some(item => String(item.id) === segmentId);
            if (removed && present) return true;
            if (!present) removed = true;
        }
    }
    return false;
}

export function commandFingerprint(value: unknown): string {
    const canonical = (item: unknown): unknown => {
        if (Array.isArray(item)) return item.map(canonical);
        if (!item || typeof item !== "object") return item;
        return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, canonical(value)]));
    };
    const serialized = JSON.stringify(canonical(value));
    // JSON.stringify(undefined) returns undefined rather than a string. H3
    // settings commonly add fields that were absent in the prior Clip, so
    // fingerprinting that before value must remain valid and distinct from null.
    return createHash("sha256").update(serialized === undefined ? "undefined" : serialized).digest("hex");
}

export function collaborationError(code: string, message: string) {
    return Object.assign(new Error(message), { code });
}

/** IDs/字段各自编码，避免带点或斜线的 ID 误命中其他实体。 */
function paths(operation: CanvasOperation): string[][] {
    const node = ["nodes", String(operation.id || operation.nodeId || "")];
    const fields = (base: string[], value: unknown, deleted: unknown = []) => [
        ...Object.keys(value && typeof value === "object" ? value : {}),
        ...(Array.isArray(deleted) ? deleted.map(String) : []),
    ].map((field) => [...base, field]);
    switch (operation.type) {
        case "text_suggestion": return [];
        case "update_node": return [...fields(node, operation.patch), ...fields([...node, "metadata"], operation.metadata, operation.metadataDelete)];
        case "update_h3_segment": return fields([...node, "metadata", "segments", String(operation.segmentId)], operation.patch, operation.patchDelete);
        case "restore_h3_output": return [[...node, "metadata", "segments", String(operation.segmentId)]];
        case "add_h3_segment": return [[...node, "metadata", "segments", String((operation.segment as Record<string, unknown>)?.id)]];
        case "delete_h3_segment": return [[...node, "metadata", "segments", String(operation.segmentId)]];
        case "replace_h3_segments": return [[...node, "metadata", "segments"]];
        case "add_node": return [node];
        case "delete_node": return (Array.isArray(operation.ids) ? operation.ids : [operation.id]).map((id) => ["nodes", String(id)]);
        case "update_project": return fields(["project"], operation.patch);
        case "connect_nodes": return [["connections", String(operation.id || `${operation.fromNodeId}:${operation.toNodeId}:${operation.role || ""}`)]];
        case "delete_connections": return operation.all ? [["connections"]] : (Array.isArray(operation.ids) ? operation.ids : [operation.id]).map((id) => ["connections", String(id)]);
        case "upsert_reference_asset": return [["references", String((operation.asset as Record<string, unknown>)?.id)]];
        case "delete_reference_asset": return [["references", String(operation.assetId)]];
        default: return [["exclusive"]];
    }
}

export function concurrentCommandConflicts(incoming: CanvasOperation[], committed: CanvasOperation[]): string[] {
    const remote = committed.flatMap(paths);
    return incoming.flatMap((operation) => {
        if (["text_update", "text_replace", "save_text_suggestion", "resolve_text_suggestion"].includes(operation.type)) return [];
        // 删除是幂等命令；不因他人曾修改目标而拒绝删除。
        if (["delete_node", "delete_connections", "delete_h3_segment", "delete_reference_asset"].includes(operation.type)) return [];
        return paths(operation).filter((path) => remote.some((other) => {
            if (path[0] === "exclusive" || other[0] === "exclusive") return true;
            const matches = path.slice(0, Math.min(path.length, other.length)).every((part, index) => part === other[index]);
            // 布局与布局按提交顺序处理；删除/替换整个节点仍然冲突。
            const layout = path.length === 3 && other.length === 3 && ["position", "width", "height"].includes(path[2]);
            return matches && !layout;
        })).map((path) => path.join("/"));
    });
}

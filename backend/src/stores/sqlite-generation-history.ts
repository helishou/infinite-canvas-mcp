import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { CanvasProject } from "../db.js";
import type { GenerationLog, GenerationLogStatus, MediaFile } from "../engine-contract/contracts.js";
import { encodeStoredJson } from "../json-storage.js";
import { parseJsonArray, parseJsonObject } from "./sqlite-json-rows.js";

/** Generation history uses the same connection as task and canvas writes. */
export class SqliteGenerationHistory {
    constructor(
        private readonly db: DatabaseSync,
        private readonly readCanvasPoint: (id: string, nodeId: string) => CanvasProject | null,
        private readonly readMediaFile: (key: string) => MediaFile | null,
    ) {}

    createGenerationLog(input: Omit<GenerationLog, "id" | "createdAt" | "updatedAt">): GenerationLog {
        const legacyId = typeof input.params?.legacyLogId === "string" ? input.params.legacyLogId : "";
        if (legacyId) {
            const existing = this.db.prepare(
                "SELECT id FROM generation_logs WHERE project_id = ? AND json_extract(stored_json_text(params_json), '$.legacyLogId') = ? LIMIT 1"
            ).get(input.projectId, legacyId) as { id?: string } | undefined;
            if (existing?.id) return this.getGenerationLog(existing.id)!;
        }
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        this.db.prepare(`
            INSERT INTO generation_logs
                (id, project_id, node_id, segment_id, status, platform, source, workflow, model, task_mode, prompt,
                 references_json, input_counts_json, runtime_task_id, prompt_id, started_at, finished_at,
                 duration_ms, outputs_json, error, params_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, input.projectId, input.nodeId || null, input.segmentId || null, input.status, input.platform,
            input.source || "pipeline", input.workflow || null, input.model || null, input.taskMode || null, input.prompt || null,
            JSON.stringify(input.references || []), JSON.stringify(input.inputCounts || {}),
            input.runtimeTaskId || null, input.promptId || null,
            input.startedAt || now, input.finishedAt || null, input.durationMs || 0,
            JSON.stringify(input.outputs || []), input.error || null,
            encodeStoredJson(input.params || {}), now, now,
        );
        // 原「每项目保留最近 500 条」写入时自动 DELETE 已移除（capacity-optimization-plan v3 §1.5）：
        // 该删除无保护条件，会删掉被正式绑定/活动节点/恢复依赖引用的日志。
        // 数量整理改由手动 CLI `prune-runtime-history --log-count-policy=existing-500` 执行，
        // 受保护、非终态、关联任务未到期的记录允许超过目标。
        return this.getGenerationLog(id)!;
    }

    updateGenerationLog(id: string, patch: Partial<Omit<GenerationLog, "id" | "projectId" | "createdAt">>): GenerationLog {
        const current = this.getGenerationLog(id);
        if (!current) throw new Error(`Generation log not found: ${id}`);
        const terminal = new Set<GenerationLogStatus>(["success", "failed", "cancelled"]);
        if (terminal.has(current.status) && patch.status && !terminal.has(patch.status)) return current;
        const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
        if (terminal.has(next.status) && next.params?.waitReason) next.params = { ...next.params, waitReason: "" };
        this.db.prepare(`
            UPDATE generation_logs SET
                node_id=?, segment_id=?, status=?, platform=?, source=?, workflow=?, model=?, task_mode=?, prompt=?,
                references_json=?, input_counts_json=?, runtime_task_id=?, prompt_id=?,
                started_at=?, finished_at=?, duration_ms=?, outputs_json=?, error=?, params_json=?, updated_at=?
            WHERE id=?
        `).run(
            next.nodeId || null, next.segmentId || null, next.status, next.platform,
            next.source || "pipeline", next.workflow || null, next.model || null, next.taskMode || null, next.prompt || null,
            JSON.stringify(next.references || []), JSON.stringify(next.inputCounts || {}),
            next.runtimeTaskId || null, next.promptId || null,
            next.startedAt, next.finishedAt || null, next.durationMs || 0,
            JSON.stringify(next.outputs || []), next.error || null,
            encodeStoredJson(next.params || {}), next.updatedAt, id,
        );
        return this.getGenerationLog(id)!;
    }

    /**
     * 孤儿生成日志：停在 queued/running，但绑定的任务已不存在或已到终态（进程在派发中途被打断常见）。
     * 不清理会永久把队列统计顶成「运行中 1」，而队列列表又没有对应行。
     * graceMinutes 给正常派发留「日志先建、任务 ID 后补」的窗口。
     */
    reconcileStaleGenerationLogs(graceMinutes = 10): number {
        const cutoff = new Date(Date.now() - graceMinutes * 60_000).toISOString();
        const now = new Date().toISOString();
        const result = this.db.prepare(`
            UPDATE generation_logs SET
                status = 'cancelled',
                error = COALESCE(error, '调度孤儿：日志停在排队/运行，但任务已不存在或已到终态，自动关闭'),
                finished_at = COALESCE(finished_at, updated_at),
                updated_at = ?
            WHERE status IN ('queued', 'running')
                AND COALESCE(created_at, started_at) < ?
                AND (runtime_task_id IS NULL OR NOT EXISTS (
                    SELECT 1 FROM tasks WHERE tasks.id = generation_logs.runtime_task_id
                        AND tasks.status IN ('running', 'queued', 'awaiting_confirmation')
                ))
        `).run(now, cutoff);
        return Number(result.changes);
    }

    getGenerationLog(id: string): GenerationLog | null {
        const row = this.db.prepare("SELECT * FROM generation_logs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? generationLogFromRow(row) : null;
    }

    listGenerationLogs(options: { projectId?: string; projectIds?: string[]; nodeId?: string; segmentId?: string; runtimeTaskId?: string; platform?: string; model?: string; status?: GenerationLogStatus; from?: string; to?: string; limit?: number; offset?: number; summary?: boolean } = {}): GenerationLog[] {
        const clauses: string[] = [];
        const values: Array<string | number> = [];
        if (options.projectId) { clauses.push("project_id = ?"); values.push(options.projectId); }
        if (options.projectIds?.length) { clauses.push(`project_id IN (${options.projectIds.map(() => "?").join(",")})`); values.push(...options.projectIds); }
        if (options.nodeId) { clauses.push("node_id = ?"); values.push(options.nodeId); }
        if (options.segmentId) { clauses.push("segment_id = ?"); values.push(options.segmentId); }
        if (options.runtimeTaskId) { clauses.push("runtime_task_id = ?"); values.push(options.runtimeTaskId); }
        if (options.platform) { clauses.push("platform = ?"); values.push(options.platform); }
        if (options.model) { clauses.push("model = ?"); values.push(options.model); }
        if (options.status) { clauses.push("status = ?"); values.push(options.status); }
        if (options.from) { clauses.push("created_at >= ?"); values.push(options.from); }
        if (options.to) { clauses.push("created_at <= ?"); values.push(options.to); }
        const limit = Math.max(1, Math.min(500, Number(options.limit || 500)));
        const offset = Math.max(0, Number(options.offset || 0));
        const rows = this.db.prepare(
            `SELECT * FROM generation_logs ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
        ).all(...values, limit, offset) as Array<Record<string, unknown>>;
        return rows.map((row) => this.withLegacyTailFrameMedia(generationLogFromRow(row, options.summary === true)));
    }

    /** Older H3 logs saved a captured tail's file path without its media key. Resolve it for display without rewriting the historical log. */
    private withLegacyTailFrameMedia(log: GenerationLog): GenerationLog {
        if (!log.references.some((reference) => reference.runtime === true && String(reference.id || "").startsWith("runtime-tail-") && !reference.storageKey && !reference.url && typeof reference.resolved === "string")) return log;
        const findMedia = this.db.prepare("SELECT storage_key, mime_type FROM media_files WHERE file_path = ? LIMIT 1");
        let changed = false;
        const references = log.references.map((reference) => {
            if (reference.runtime !== true || !String(reference.id || "").startsWith("runtime-tail-") || reference.storageKey || reference.url || typeof reference.resolved !== "string") return reference;
            const media = findMedia.get(reference.resolved) as { storage_key?: string; mime_type?: string } | undefined;
            if (!media?.storage_key || !String(media.mime_type || "").startsWith("image/")) return reference;
            changed = true;
            return { ...reference, storageKey: media.storage_key, mimeType: media.mime_type };
        });
        return changed ? { ...log, references } : log;
    }

    deleteGenerationLogs(options: { id?: string; projectId?: string; nodeId?: string }): number {
        const clauses: string[] = [];
        const values: Array<string> = [];
        if (options.id) { clauses.push("id = ?"); values.push(options.id); }
        if (options.projectId) { clauses.push("project_id = ?"); values.push(options.projectId); }
        if (options.nodeId) { clauses.push("node_id = ?"); values.push(options.nodeId); }
        if (!clauses.length) throw new Error("Generation log delete requires a scope");
        return Number(this.db.prepare(`DELETE FROM generation_logs WHERE ${clauses.join(" AND ")}`).run(...values).changes);
    }

    /**
     * 取一个 H3 节点的运行历史产物（按时间倒序、按 url 去重）。
     * 不返回 sourcePrompt——体积大、用途窄；要看 prompt 用 listGenerationLogs({ nodeId })。
     * 替代老的 metadata.materials 数组（迁移 v4 起停摆）。
     *
     * @param segmentId 可选；仅返回该片段的历史。
     */
    getH3NodeMaterials(projectId: string, nodeId: string, limit = 200, segmentId?: string): Array<{ url: string; storageKey?: string; mimeType?: string; width?: number | null; height?: number | null; name?: string; segmentId?: string; createdAt: string }> {
        const clauses = ["project_id = ?", "node_id = ?"];
        const values: Array<string | number> = [projectId, nodeId];
        if (segmentId) { clauses.push("segment_id = ?"); values.push(segmentId); }
        const safeLimit = Math.max(1, Math.min(500, limit));
        const rows = this.db.prepare(
            `SELECT segment_id, outputs_json, created_at
             FROM generation_logs
             WHERE ${clauses.join(" AND ")}
             ORDER BY created_at DESC
             LIMIT ?`
        ).all(...values, safeLimit) as Array<{ segment_id: string | null; outputs_json: string; created_at: string }>;
        const seen = new Set<string>();
        const out: Array<{ url: string; storageKey?: string; mimeType?: string; width?: number | null; height?: number | null; name?: string; segmentId?: string; createdAt: string }> = [];
        for (const row of rows) {
            let outputs: unknown;
            try { outputs = JSON.parse(row.outputs_json); } catch { continue; }
            if (!Array.isArray(outputs)) continue;
            for (const item of outputs) {
                if (!item || typeof item !== "object") continue;
                const o = item as Record<string, unknown>;
                const url = String(o.url || o.video_url || "");
                if (!url || seen.has(url)) continue;
                seen.add(url);
                out.push({
                    url,
                    storageKey: o.storageKey ? String(o.storageKey) : undefined,
                    mimeType: o.mimeType ? String(o.mimeType) : undefined,
                    width: o.width != null ? Number(o.width) : null,
                    height: o.height != null ? Number(o.height) : null,
                    name: o.name ? String(o.name) : undefined,
                    segmentId: row.segment_id || undefined,
                    createdAt: row.created_at,
                });
            }
        }
        const project = this.readCanvasPoint(projectId, nodeId);
        const node = (project?.nodes as Array<Record<string, any>> | undefined)?.find(item => String(item.id) === nodeId);
        const segments = Array.isArray(node?.metadata?.segments) ? node!.metadata.segments as Array<Record<string, any>> : [];
        for (const segment of segments) {
            const targetSegmentId = String(segment.id || "");
            if (segmentId && targetSegmentId !== segmentId) continue;
            const origin = segment.archivedResultOrigin && typeof segment.archivedResultOrigin === "object" && !Array.isArray(segment.archivedResultOrigin)
                ? segment.archivedResultOrigin as Record<string, unknown> : undefined;
            if (!origin) continue;
            const sourceNodeId = String(origin.sourceNodeId || ""), sourceSegmentId = String(origin.sourceSegmentId || "");
            const storageKey = String(origin.storageKey || ""), logId = String(origin.generationLogId || "");
            if (!sourceNodeId || !sourceSegmentId || !storageKey || !logId) continue;
            const log = this.getGenerationLog(logId);
            if (!log || log.projectId !== projectId || log.nodeId !== sourceNodeId || log.segmentId !== sourceSegmentId || log.status !== "success") continue;
            const output = log.outputs.find(item => item.storageKey === storageKey && String(item.mimeType || "video/mp4").startsWith("video/"));
            const media = this.readMediaFile(storageKey);
            if (!output || !media || !fs.existsSync(media.filePath)) continue;
            const url = String(output.url || output.video_url || `/media/${encodeURIComponent(storageKey)}`);
            if (seen.has(url)) continue;
            seen.add(url);
            out.push({ url, storageKey, mimeType: String(output.mimeType || media.mimeType), width: media.width || 0, height: media.height || 0,
                name: String(output.name || output.filename || ""), segmentId: targetSegmentId, createdAt: log.finishedAt || log.startedAt });
        }
        out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return out.slice(0, safeLimit);
    }

    // ── MCP observability ─────────────────────────────────────────────────
}

function generationLogFromRow(row: Record<string, unknown>, summary = false): GenerationLog {
    // 摘要只为活动行提取等待原因。已结束的历史不解压大参数列，也不暴露旧等待提示。
    const active = row.status === "queued" || row.status === "running";
    const params = !summary || active ? parseJsonObject(row.params_json) : {};
    const waitReason = active && typeof params.waitReason === "string" ? params.waitReason.trim() : "";
    return {
        id: String(row.id),
        projectId: String(row.project_id),
        nodeId: row.node_id ? String(row.node_id) : undefined,
        segmentId: row.segment_id ? String(row.segment_id) : undefined,
        status: String(row.status) as GenerationLogStatus,
        platform: String(row.platform),
        source: (row.source ? String(row.source) : "pipeline") as GenerationLog["source"],
        workflow: row.workflow ? String(row.workflow) : undefined,
        model: row.model ? String(row.model) : undefined,
        taskMode: row.task_mode ? String(row.task_mode) : undefined,
        prompt: row.prompt ? String(row.prompt) : undefined,
        references: summary ? [] : parseJsonArray(row.references_json) as Array<Record<string, unknown>>,
        inputCounts: summary ? {} : Object.fromEntries(Object.entries(parseJsonObject(row.input_counts_json)).map(([key, value]) => [key, Number(value) || 0])),
        runtimeTaskId: row.runtime_task_id ? String(row.runtime_task_id) : undefined,
        promptId: row.prompt_id ? String(row.prompt_id) : undefined,
        startedAt: String(row.started_at),
        finishedAt: row.finished_at ? String(row.finished_at) : undefined,
        durationMs: Number(row.duration_ms || 0),
        outputs: parseJsonArray(row.outputs_json) as Array<Record<string, unknown>>,
        error: row.error ? String(row.error) : undefined,
        params: summary ? {} : params,
        ...(waitReason ? { waitReason } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
}

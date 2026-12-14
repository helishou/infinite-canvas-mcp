import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { McpObservabilityEvent, McpObservabilityEventInput } from "../db.js";
import { mcpEfficiencyReport } from "../mcp-efficiency-report.js";
import type { McpObservabilityReportOptions, SettingStore } from "./types.js";
import { parseJsonObject } from "./sqlite-json-rows.js";

/** Report queries and marker preferences stay separate from canvas/task persistence. */
export class SqliteMcpObservability {
    constructor(private readonly db: DatabaseSync, private readonly settings: Pick<SettingStore, "get" | "set">) {}

    createMcpObservabilityEvent(input: McpObservabilityEventInput): McpObservabilityEvent {
        const event: McpObservabilityEvent = { ...input, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
        this.db.prepare(`
            INSERT INTO mcp_observability_events (
                id, session_id, trace_id, event, tool, project_id, node_id, operation_id, task_id,
                duration_ms, error_code, recoverable, suggested_tool, input_summary_json, output_summary_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            event.id, event.sessionId, event.traceId, event.event, event.tool,
            event.projectId || null, event.nodeId || null, event.operationId || null, event.taskId || null,
            event.durationMs == null ? null : Math.max(0, Math.round(event.durationMs)), event.errorCode || null,
            event.recoverable == null ? null : event.recoverable ? 1 : 0, event.suggestedTool || null,
            JSON.stringify(event.inputSummary || {}), JSON.stringify(event.outputSummary || {}), event.createdAt,
        );
        return event;
    }

    listMcpObservabilityEvents(traceId: string): McpObservabilityEvent[] {
        const rows = this.db.prepare("SELECT * FROM mcp_observability_events WHERE trace_id = ? ORDER BY created_at, id").all(traceId) as Array<Record<string, unknown>>;
        return rows.map(mcpObservabilityEventFromRow);
    }

    listMcpOptimizationMarkers() {
        const value = this.settings.get("mcp.optimizationMarkers");
        return Array.isArray(value) ? value : [];
    }

    saveMcpOptimizationMarker(input: { at?: string; label?: string }) {
        const at = new Date(input.at || Date.now());
        if (!Number.isFinite(at.getTime())) throw new Error("优化标记时间无效");
        const label = String(input.label || "").trim() || "MCP 优化";
        const current = this.listMcpOptimizationMarkers().filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
        const marker = { id: crypto.randomUUID(), at: at.toISOString(), label: label.slice(0, 120), createdAt: new Date().toISOString() };
        this.settings.set("mcp.optimizationMarkers", [...current, marker].sort((left, right) => String(left.at).localeCompare(String(right.at))));
        return marker;
    }

    deleteMcpOptimizationMarker(id: string) {
        const existing = this.listMcpOptimizationMarkers();
        const current = existing.filter((item) => item && typeof item === "object" && (item as Record<string, unknown>).id !== id) as unknown[];
        if (current.length === existing.length) return false;
        this.settings.set("mcp.optimizationMarkers", current);
        return true;
    }

    getMcpObservabilityReport(options: McpObservabilityReportOptions = {}) {
        const dateFilter = mcpObservabilityDateFilter(options);
        const totals = this.db.prepare(`
            SELECT
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') THEN json_extract(input_summary_json,'$.inputBytes') END) AS total_input_bytes,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') THEN json_extract(output_summary_json,'$.outputBytes') END) AS total_output_bytes,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') AND json_extract(input_summary_json,'$.inputBytes') IS NOT NULL THEN 1 ELSE 0 END) AS input_byte_sized_calls,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') AND json_extract(output_summary_json,'$.outputBytes') IS NOT NULL THEN 1 ELSE 0 END) AS output_byte_sized_calls,
                SUM(CASE WHEN event = 'tool.started' THEN 1 ELSE 0 END) AS started,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN event = 'tool.succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN event = 'tool.failed' THEN 1 ELSE 0 END) AS failed,
                AVG(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN duration_ms END) AS average_duration_ms,
                MAX(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN duration_ms END) AS max_duration_ms,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN json_extract(output_summary_json, '$.outputChars') ELSE 0 END) AS total_output_chars,
                MAX(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN json_extract(output_summary_json, '$.outputChars') END) AS max_output_chars,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN json_extract(input_summary_json, '$.inputChars') ELSE 0 END) AS total_input_chars,
                MAX(CASE WHEN event IN ('tool.succeeded', 'tool.failed') THEN json_extract(input_summary_json, '$.inputChars') END) AS max_input_chars,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') AND json_extract(output_summary_json, '$.outputChars') IS NOT NULL THEN 1 ELSE 0 END) AS output_sized_calls,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') AND json_extract(input_summary_json, '$.inputChars') IS NOT NULL THEN 1 ELSE 0 END) AS input_sized_calls,
                SUM(CASE WHEN event IN ('tool.succeeded', 'tool.failed') AND json_extract(output_summary_json, '$.outputChars') >= 100000 THEN 1 ELSE 0 END) AS oversized_calls
            FROM mcp_observability_events
            ${dateFilter.whereWhere}
        `).get(...dateFilter.params) as Record<string, unknown>;
        const byTool = this.db.prepare(`
            WITH terminal AS (
                SELECT *,
                    ROW_NUMBER() OVER (PARTITION BY tool ORDER BY duration_ms) AS duration_rank,
                    COUNT(*) OVER (PARTITION BY tool) AS tool_count
                FROM mcp_observability_events
                WHERE event IN ('tool.succeeded', 'tool.failed')
                  ${dateFilter.where}
            )
            SELECT tool,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') THEN json_extract(input_summary_json,'$.inputBytes') END) AS total_input_bytes,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') THEN json_extract(output_summary_json,'$.outputBytes') END) AS total_output_bytes,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') AND json_extract(input_summary_json,'$.inputBytes') IS NOT NULL THEN 1 ELSE 0 END) AS input_byte_sized_calls,
                SUM(CASE WHEN event IN ('tool.succeeded','tool.failed') AND json_extract(output_summary_json,'$.outputBytes') IS NOT NULL THEN 1 ELSE 0 END) AS output_byte_sized_calls,
                COUNT(*) AS calls,
                SUM(CASE WHEN event = 'tool.succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN event = 'tool.failed' THEN 1 ELSE 0 END) AS failed,
                AVG(duration_ms) AS average_duration_ms,
                MAX(duration_ms) AS max_duration_ms,
                MAX(CASE WHEN duration_rank = CAST((tool_count * 95 + 99) / 100 AS INTEGER) THEN duration_ms END) AS p95_duration_ms,
                SUM(CASE WHEN json_extract(input_summary_json, '$.inputChars') IS NOT NULL OR json_extract(output_summary_json, '$.outputChars') IS NOT NULL THEN 1 ELSE 0 END) AS sized_calls,
                SUM(CASE WHEN json_extract(output_summary_json, '$.outputChars') IS NOT NULL THEN 1 ELSE 0 END) AS output_sized_calls,
                SUM(CASE WHEN json_extract(input_summary_json, '$.inputChars') IS NOT NULL THEN 1 ELSE 0 END) AS input_sized_calls,
                MAX(json_extract(output_summary_json, '$.outputChars')) AS max_output_chars,
                SUM(json_extract(output_summary_json, '$.outputChars')) AS total_output_chars,
                MAX(json_extract(input_summary_json, '$.inputChars')) AS max_input_chars,
                SUM(json_extract(input_summary_json, '$.inputChars')) AS total_input_chars
            FROM terminal
            GROUP BY tool ORDER BY calls DESC, tool
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const errors = this.db.prepare(`
            SELECT error_code AS code, COUNT(*) AS count
            FROM mcp_observability_events
            WHERE event = 'tool.failed' AND error_code IS NOT NULL
              ${dateFilter.where}
            GROUP BY error_code ORDER BY count DESC, error_code
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const taskObservationEvents = this.db.prepare(`
            SELECT tool, task_id, event, output_summary_json, created_at, id
            FROM mcp_observability_events
            WHERE event IN ('tool.succeeded', 'tool.failed')
              AND (task_id IS NOT NULL OR output_summary_json != '{}')
              ${dateFilter.where}
            ORDER BY created_at, id
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const observedTasks = collectObservedTaskLinks(taskObservationEvents);
        const taskStatusQuery = this.db.prepare("SELECT status, error FROM tasks WHERE id = ?");
        const taskStatusesByStatus = new Map<string, number>();
        const taskOutcomesByToolMap = new Map<string, number>();
        const taskFailureCategories = new Map<string, number>();
        for (const link of observedTasks.links) {
            const row = taskStatusQuery.get(link.taskId) as { status?: unknown; error?: unknown } | undefined;
            const status = String(row?.status || "missing");
            taskStatusesByStatus.set(status, (taskStatusesByStatus.get(status) || 0) + 1);
            const key = `${link.tool}\u0000${status}`;
            taskOutcomesByToolMap.set(key, (taskOutcomesByToolMap.get(key) || 0) + 1);
            if (["failed", "cancelled", "missing"].includes(status)) {
                const category = status === "missing" ? "TASK_MISSING" : status === "cancelled" ? "TASK_CANCELLED" : structuredTaskErrorCode(row?.error) || "TASK_FAILED_UNCLASSIFIED";
                const failureKey = `${link.tool}\u0000${category}`;
                taskFailureCategories.set(failureKey, (taskFailureCategories.get(failureKey) || 0) + 1);
            }
        }
        const recovery = this.db.prepare(`
            WITH terminal AS (
                SELECT session_id, event, tool, suggested_tool, created_at, id,
                    LEAD(event) OVER (PARTITION BY session_id ORDER BY created_at, id) AS next_event,
                    LEAD(tool) OVER (PARTITION BY session_id ORDER BY created_at, id) AS next_tool
                FROM mcp_observability_events
                WHERE event IN ('tool.succeeded', 'tool.failed')
                  ${dateFilter.where}
            )
            SELECT COUNT(*) AS suggested,
                SUM(CASE WHEN next_tool = suggested_tool THEN 1 ELSE 0 END) AS followed,
                SUM(CASE WHEN next_event = 'tool.succeeded' AND next_tool = suggested_tool THEN 1 ELSE 0 END) AS succeeded
            FROM terminal WHERE event = 'tool.failed' AND suggested_tool IS NOT NULL
        `).get(...dateFilter.params) as Record<string, unknown>;
        const sessions = this.db.prepare(`
            SELECT COUNT(*) AS total, AVG(calls) AS average_calls, MAX(calls) AS max_calls
            FROM (
                SELECT session_id, COUNT(*) AS calls
                FROM mcp_observability_events
                WHERE event IN ('tool.succeeded', 'tool.failed')
                  ${dateFilter.where}
                GROUP BY session_id
            )
        `).get(...dateFilter.params) as Record<string, unknown>;
        const terminalDurationRows = this.db.prepare(`
            SELECT tool, duration_ms, output_summary_json
            FROM mcp_observability_events
            WHERE event IN ('tool.succeeded', 'tool.failed') AND duration_ms IS NOT NULL
              ${dateFilter.where}
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const allLatency = summarizeDurations(terminalDurationRows);
        const ordinaryLatency = summarizeDurations(terminalDurationRows.filter((row) => !waitsForTasks(row.output_summary_json, row.tool)));
        const waitingLatency = summarizeDurations(terminalDurationRows.filter((row) => waitsForTasks(row.output_summary_json, row.tool)));
        const ordinaryByTool = new Map<string, Array<Record<string, unknown>>>();
        for (const row of terminalDurationRows) {
            if (waitsForTasks(row.output_summary_json, row.tool)) continue;
            const tool = String(row.tool || "");
            const rows = ordinaryByTool.get(tool) || [];
            rows.push(row);
            ordinaryByTool.set(tool, rows);
        }
        const daily = this.db.prepare(`
            SELECT date(created_at, 'localtime') AS date,
                COUNT(*) AS calls,
                SUM(CASE WHEN event = 'tool.succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN event = 'tool.failed' THEN 1 ELSE 0 END) AS failed,
                AVG(duration_ms) AS average_duration_ms,
                AVG(CASE WHEN json_extract(output_summary_json, '$.outputChars') IS NOT NULL THEN json_extract(output_summary_json, '$.outputChars') END) AS average_output_chars
            FROM mcp_observability_events
            WHERE event IN ('tool.succeeded', 'tool.failed')
              ${dateFilter.where}
            GROUP BY date(created_at, 'localtime') ORDER BY date
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const dailyByTool = this.db.prepare(`
            SELECT date(created_at, 'localtime') AS date, tool,
                COUNT(*) AS calls,
                SUM(CASE WHEN event = 'tool.succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN event = 'tool.failed' THEN 1 ELSE 0 END) AS failed,
                AVG(duration_ms) AS average_duration_ms,
                AVG(CASE WHEN json_extract(output_summary_json, '$.outputChars') IS NOT NULL THEN json_extract(output_summary_json, '$.outputChars') END) AS average_output_chars
            FROM mcp_observability_events
            WHERE event IN ('tool.succeeded', 'tool.failed')
              ${dateFilter.where}
            GROUP BY date(created_at, 'localtime'), tool
            ORDER BY date, tool
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const failuresByTool = this.db.prepare(`
            SELECT tool, COALESCE(error_code, 'UNKNOWN') AS code, COUNT(*) AS count,
                (
                    SELECT latest.trace_id
                    FROM mcp_observability_events AS latest
                    WHERE latest.event = 'tool.failed'
                      AND latest.tool = events.tool
                      AND COALESCE(latest.error_code, 'UNKNOWN') = COALESCE(events.error_code, 'UNKNOWN')
                      ${dateFilter.where}
                    ORDER BY latest.created_at DESC, latest.id DESC
                    LIMIT 1
                ) AS latest_trace_id
            FROM mcp_observability_events AS events
            WHERE event = 'tool.failed'
              ${dateFilter.where}
            GROUP BY tool, COALESCE(error_code, 'UNKNOWN')
            ORDER BY count DESC, tool, code
        `).all(...dateFilter.params, ...dateFilter.params) as Array<Record<string, unknown>>;
        const transitions = this.db.prepare(`
            WITH terminal AS (
                SELECT session_id, tool,
                    LEAD(tool) OVER (PARTITION BY session_id ORDER BY created_at, id) AS next_tool
                FROM mcp_observability_events
                WHERE event IN ('tool.succeeded', 'tool.failed')
                  ${dateFilter.where}
            )
            SELECT tool AS from_tool, next_tool AS to_tool, COUNT(*) AS count
            FROM terminal
            WHERE next_tool IS NOT NULL
            GROUP BY tool, next_tool
            ORDER BY count DESC, from_tool, to_tool
        `).all(...dateFilter.params) as Array<Record<string, unknown>>;
        const taskOutcomesByTool = [...taskOutcomesByToolMap.entries()]
            .map(([key, count]) => {
                const [tool, status] = key.split("\u0000");
                return { tool, status, count };
            })
            .sort((left, right) => right.count - left.count || left.tool.localeCompare(right.tool) || left.status.localeCompare(right.status));
        const started = Number(totals.started || 0);
        const completed = Number(totals.completed || 0);
        const succeeded = Number(totals.succeeded || 0);
        const recoverySuggested = Number(recovery.suggested || 0);
        const recoveryFollowed = Number(recovery.followed || 0);
        const recoverySucceeded = Number(recovery.succeeded || 0);
        const toolMetrics = byTool.map((row) => metricRow({
            ...row,
            ordinary_p95_duration_ms: ordinaryByTool.has(String(row.tool || ""))
                ? summarizeDurations(ordinaryByTool.get(String(row.tool || "")) || []).p95DurationMs
                : null,
        }));
        const dailyByToolMetrics = dailyByTool.map((row) => {
            const calls = Number(row.calls || 0);
            const succeeded = Number(row.succeeded || 0);
            return {
                date: String(row.date || ""),
                tool: String(row.tool || ""),
                calls,
                succeeded,
                failed: Number(row.failed || 0),
                successRate: calls ? succeeded / calls : null,
                averageDurationMs: row.average_duration_ms == null ? null : Math.round(Number(row.average_duration_ms)),
                averageOutputChars: row.average_output_chars == null ? null : Math.round(Number(row.average_output_chars)),
            };
        });
        const taskOutcomeMetrics = taskOutcomesByTool.map((row) => ({ tool: String(row.tool || ""), status: String(row.status || "unknown"), count: Number(row.count || 0) }));
        // 单次返回体超过该字符数即视为「会显著占用模型上下文」。实测 canvas_get_state 单次
        // 可达 2.2M 字符（≈55 万 tokens），阈值取 100k 字符以覆盖严重情形而不误报普通工具。
        const payloadWarnChars = 100_000;
        const oversizedCalls = Number(totals.oversized_calls || 0);
        const payloadTotals = {
            outputSizedCalls: Number(totals.output_sized_calls || 0),
            inputSizedCalls: Number(totals.input_sized_calls || 0),
            totalInputChars: Number(totals.total_input_chars || 0),
            totalOutputChars: Number(totals.total_output_chars || 0),
            maxOutputChars: totals.max_output_chars == null ? null : Number(totals.max_output_chars),
            maxInputChars: totals.max_input_chars == null ? null : Number(totals.max_input_chars),
        };
        const diagnostics = buildMcpObservabilityDiagnostics({
            started,
            completed,
            succeeded,
            failed: Number(totals.failed || 0),
            p95DurationMs: allLatency.p95DurationMs,
            recoverySuggested,
            recoveryFollowed,
            recoverySucceeded,
            tools: toolMetrics,
            taskOutcomes: taskOutcomeMetrics,
            payloadWarnChars,
            oversizedCalls,
        });
        return {
            generatedAt: new Date().toISOString(),
            efficiency: mcpEfficiencyReport(this.db, dateFilter, options.view === "full"),
            calls: {
                started,
                completed,
                incomplete: Math.max(0, started - completed),
                succeeded,
                failed: Number(totals.failed || 0),
                successRate: completed ? succeeded / completed : null,
                averageDurationMs: totals.average_duration_ms == null ? null : Math.round(Number(totals.average_duration_ms)),
                maxDurationMs: totals.max_duration_ms == null ? null : Number(totals.max_duration_ms),
                p95DurationMs: allLatency.p95DurationMs,
            },
            sessions: {
                total: Number(sessions.total || 0),
                averageCalls: sessions.average_calls == null ? null : Number(Number(sessions.average_calls).toFixed(1)),
                maxCalls: Number(sessions.max_calls || 0),
            },
            recovery: {
                suggested: recoverySuggested,
                followed: recoveryFollowed,
                succeeded: recoverySucceeded,
                followRate: recoverySuggested ? recoveryFollowed / recoverySuggested : null,
                successRate: recoverySuggested ? recoverySucceeded / recoverySuggested : null,
                followedSuccessRate: recoveryFollowed ? recoverySucceeded / recoveryFollowed : null,
                observation: "same_session_adjacent_terminal_call",
            },
            byTool: toolMetrics,
            errors: errors.map((row) => ({ code: String(row.code || "UNKNOWN"), count: Number(row.count || 0) })),
            failuresByTool: failuresByTool.map((row) => ({ tool: String(row.tool || ""), code: String(row.code || "UNKNOWN"), count: Number(row.count || 0), latestTraceId: row.latest_trace_id ? String(row.latest_trace_id) : undefined })),
            taskStatuses: [...taskStatusesByStatus.entries()].map(([status, count]) => ({ status, count })).sort((left, right) => right.count - left.count || left.status.localeCompare(right.status)),
            taskOutcomesByTool: taskOutcomeMetrics,
            taskFailureCategories: [...taskFailureCategories.entries()].map(([key, count]) => { const [tool, category] = key.split("\u0000"); return { tool, category, count }; }).sort((left, right) => right.count - left.count || left.tool.localeCompare(right.tool) || left.category.localeCompare(right.category)),
            taskAssociation: {
                incomplete: observedTasks.incomplete,
                note: observedTasks.incomplete
                    ? "部分历史事件只保存了任务数量，未保存全部 taskId；相关任务统计可能不完整。"
                    : "当前任务统计按创建工具和去重后的 taskId 计算。",
            },
            latency: {
                ordinary: ordinaryLatency,
                waiting: waitingLatency,
            },
            // MCP 输入/输出大小统计：字符数为序列化后的长度，token 为 4 字符≈1 token 的粗估。
            payload: {
                outputSizedCalls: payloadTotals.outputSizedCalls,
                inputSizedCalls: payloadTotals.inputSizedCalls,
                totalInputChars: payloadTotals.totalInputChars,
                totalOutputChars: payloadTotals.totalOutputChars,
                totalInputBytes: totals.total_input_bytes == null ? null : Number(totals.total_input_bytes),
                totalOutputBytes: totals.total_output_bytes == null ? null : Number(totals.total_output_bytes),
                inputByteSizedCalls: Number(totals.input_byte_sized_calls || 0),
                outputByteSizedCalls: Number(totals.output_byte_sized_calls || 0),
                estimatedTotalInputTokens: Math.round(payloadTotals.totalInputChars / 4),
                estimatedTotalOutputTokens: Math.round(payloadTotals.totalOutputChars / 4),
                averageOutputChars: payloadTotals.outputSizedCalls ? Math.round(payloadTotals.totalOutputChars / payloadTotals.outputSizedCalls) : null,
                maxOutputChars: payloadTotals.maxOutputChars,
                maxOutputTokens: payloadTotals.maxOutputChars == null ? null : Math.round(payloadTotals.maxOutputChars / 4),
                maxInputChars: payloadTotals.maxInputChars,
                warnThresholdChars: payloadWarnChars,
                oversizedCalls,
                note: "仅统计已记录 inputSummary/outputSummary 的调用；早期事件缺少尺寸字段时不参与均值计算。",
            },
            ...(options.view === "full" ? { transitions: transitions.map((row) => ({ fromTool: String(row.from_tool || ""), toTool: String(row.to_tool || ""), count: Number(row.count || 0) })) } : {}),
            ...(options.view === "full" ? { daily: daily.map((row) => {
                const calls = Number(row.calls || 0);
                const dailySucceeded = Number(row.succeeded || 0);
                return {
                    date: String(row.date || ""),
                    calls,
                    succeeded: dailySucceeded,
                    failed: Number(row.failed || 0),
                    successRate: calls ? dailySucceeded / calls : null,
                    averageDurationMs: row.average_duration_ms == null ? null : Math.round(Number(row.average_duration_ms)),
                    averageOutputChars: row.average_output_chars == null ? null : Math.round(Number(row.average_output_chars)),
                };
            }) } : {}),
            ...(options.view === "full" ? { dailyByTool: dailyByToolMetrics } : {}),
            filters: {
                from: options.from || null,
                to: options.to || null,
                tool: options.tool || null,
                view: options.view || "summary",
            },
            diagnostics,
        };
    }
}

function mcpObservabilityDateFilter(options: McpObservabilityReportOptions) {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.from) {
        clauses.push("date(created_at, 'localtime') >= ?");
        params.push(options.from);
    }
    if (options.to) {
        clauses.push("date(created_at, 'localtime') <= ?");
        params.push(options.to);
    }
    if (options.tool) {
        clauses.push("tool = ?");
        params.push(options.tool);
    }
    return {
        where: clauses.length ? `AND ${clauses.join(" AND ")}` : "",
        whereWhere: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
        params,
    };
}

function mcpObservabilityEventFromRow(row: Record<string, unknown>): McpObservabilityEvent {
    return {
        id: String(row.id),
        sessionId: String(row.session_id),
        traceId: String(row.trace_id),
        event: String(row.event) as McpObservabilityEvent["event"],
        tool: String(row.tool),
        projectId: row.project_id ? String(row.project_id) : undefined,
        nodeId: row.node_id ? String(row.node_id) : undefined,
        operationId: row.operation_id ? String(row.operation_id) : undefined,
        taskId: row.task_id ? String(row.task_id) : undefined,
        durationMs: row.duration_ms == null ? undefined : Number(row.duration_ms),
        errorCode: row.error_code ? String(row.error_code) : undefined,
        recoverable: row.recoverable == null ? undefined : Number(row.recoverable) === 1,
        suggestedTool: row.suggested_tool ? String(row.suggested_tool) : undefined,
        inputSummary: parseJsonObject(row.input_summary_json),
        outputSummary: parseJsonObject(row.output_summary_json),
        createdAt: String(row.created_at),
    };
}

function waitsForTasks(value: unknown, tool?: unknown) {
    return String(tool || "") === "canvas_wait_tasks" || parseJsonObject(value).waitsForTasks === true;
}

function summarizeDurations(rows: Array<Record<string, unknown>>) {
    const values = rows
        .map((row) => Number(row.duration_ms))
        .filter((value) => Number.isFinite(value))
        .sort((left, right) => left - right);
    if (!values.length)
        return {
            calls: 0,
            averageDurationMs: null as number | null,
            maxDurationMs: null as number | null,
            p95DurationMs: null as number | null,
        };
    return {
        calls: values.length,
        averageDurationMs: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length),
        maxDurationMs: values[values.length - 1],
        p95DurationMs: values[Math.max(0, Math.ceil(values.length * 0.95) - 1)],
    };
}

function collectObservedTaskLinks(rows: Array<Record<string, unknown>>) {
    const links = new Map<string, { taskId: string; tool: string }>();
    let incomplete = false;
    for (const row of rows) {
        const output = parseJsonObject(row.output_summary_json);
        const createdTaskIds = isTaskCreationTool(String(row.tool || "")) && Array.isArray(output.createdTaskIds)
            ? [...new Set(output.createdTaskIds.map(String).filter(Boolean))]
            : [];
        const scalarTaskId = isTaskCreationTool(String(row.tool || "")) && row.task_id ? String(row.task_id) : "";
        const taskIds = [...new Set([...createdTaskIds, ...(scalarTaskId ? [scalarTaskId] : [])])];
        const declaredCount = typeof output.taskCount === "number" ? output.taskCount : undefined;
        if (isTaskCreationTool(String(row.tool || "")) && declaredCount != null && declaredCount > taskIds.length)
            incomplete = true;
        for (const taskId of taskIds) {
            if (!links.has(taskId)) links.set(taskId, { taskId, tool: String(row.tool || "unknown") });
        }
    }
    return { links: [...links.values()], incomplete };
}

function isTaskCreationTool(tool: string) {
    return new Set(["canvas_generate_text", "canvas_generate_image", "canvas_generate_video", "canvas_generate_audio", "canvas_generate_image_batch", "canvas_run_generation"]).has(tool);
}

function structuredTaskErrorCode(error: unknown): string | undefined {
    if (typeof error !== "string" || !error) return undefined;
    try {
        const parsed = JSON.parse(error);
        const code = parsed && typeof parsed.code === "string" ? parsed.code : parsed && typeof parsed.errorCode === "string" ? parsed.errorCode : "";
        return /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
    } catch { return undefined; }
}

function metricRow(row: Record<string, unknown>) {
    const calls = Number(row.calls || 0);
    const succeeded = Number(row.succeeded || 0);
    const maxOutputChars = row.max_output_chars == null ? null : Number(row.max_output_chars);
    const totalOutputChars = row.total_output_chars == null ? null : Number(row.total_output_chars);
    const maxInputChars = row.max_input_chars == null ? null : Number(row.max_input_chars);
    const totalInputChars = row.total_input_chars == null ? null : Number(row.total_input_chars);
    const sizedCalls = Number(row.sized_calls || 0);
    // 输出/入参均值各自用自己的分母：某次调用只记录了入参时，不应拉低返回体均值。
    const outputSizedCalls = Number(row.output_sized_calls || 0);
    const inputSizedCalls = Number(row.input_sized_calls || 0);
    return {
        tool: String(row.tool || ""),
        calls,
        succeeded,
        failed: Number(row.failed || 0),
        successRate: calls ? succeeded / calls : null,
        averageDurationMs: row.average_duration_ms == null ? null : Math.round(Number(row.average_duration_ms)),
        maxDurationMs: row.max_duration_ms == null ? null : Number(row.max_duration_ms),
        p95DurationMs: row.p95_duration_ms == null ? null : Number(row.p95_duration_ms),
        ordinaryP95DurationMs: row.ordinary_p95_duration_ms == null ? null : Number(row.ordinary_p95_duration_ms),
        // 载荷口径：均值只对已记录尺寸的调用求平均；历史事件缺 summary 时不参与，避免把均值算低。
        sizedCalls,
        averageOutputChars: outputSizedCalls && totalOutputChars != null ? Math.round(totalOutputChars / outputSizedCalls) : null,
        maxOutputChars,
        estimatedOutputTokens: maxOutputChars == null ? null : Math.round(maxOutputChars / 4),
        estimatedMaxOutputTokens: maxOutputChars == null ? null : Math.round(maxOutputChars / 4),
        estimatedTotalOutputTokens: totalOutputChars == null ? null : Math.round(totalOutputChars / 4),
        totalInputBytes: row.total_input_bytes == null ? null : Number(row.total_input_bytes),
        totalOutputBytes: row.total_output_bytes == null ? null : Number(row.total_output_bytes),
        inputByteSizedCalls: Number(row.input_byte_sized_calls || 0),
        outputByteSizedCalls: Number(row.output_byte_sized_calls || 0),
        averageInputChars: inputSizedCalls && totalInputChars != null ? Math.round(totalInputChars / inputSizedCalls) : null,
        maxInputChars,
    };
}

function buildMcpObservabilityDiagnostics(input: {
    started: number;
    completed: number;
    succeeded: number;
    failed: number;
    p95DurationMs: number | null;
    recoverySuggested: number;
    recoveryFollowed: number;
    recoverySucceeded: number;
    tools: Array<ReturnType<typeof metricRow>>;
    taskOutcomes: Array<{ tool: string; status: string; count: number }>;
    /** 单次返回体字符数阈值：超过即认为会显著占用模型上下文。 */
    payloadWarnChars: number;
    oversizedCalls: number;
}) {
    const diagnostics: Array<{ severity: "success" | "info" | "warning" | "error"; code: string; title: string; detail: string; tool?: string }> = [];
    const incomplete = Math.max(0, input.started - input.completed);
    if (!input.completed) {
        diagnostics.push({ severity: "info", code: "NO_DATA", title: "等待真实调用数据", detail: "完成几次 MCP 画布操作后，这里会自动给出针对性的优化建议。" });
        return diagnostics;
    }
    if (incomplete) diagnostics.push({ severity: "error", code: "INCOMPLETE_CALLS", title: "存在未闭合调用", detail: `${incomplete} 次调用只有 started 事件，优先检查进程中断、连接断开或未捕获异常。` });
    const successRate = input.succeeded / input.completed;
    if (successRate < 0.9) diagnostics.push({ severity: "warning", code: "LOW_SUCCESS_RATE", title: "整体成功率偏低", detail: `当前成功率 ${(successRate * 100).toFixed(1)}%，建议先处理数量最多的错误代码和失败工具。` });
    for (const tool of input.tools) {
        if (tool.calls >= 5 && tool.failed / tool.calls >= 0.2) diagnostics.push({ severity: "warning", code: "TOOL_FAILURE_HOTSPOT", title: `${tool.tool} 失败率偏高`, detail: `${tool.calls} 次调用中失败 ${tool.failed} 次，优先检查参数说明、前置状态与错误恢复建议。`, tool: tool.tool });
        if (tool.calls >= 5 && tool.ordinaryP95DurationMs != null && tool.ordinaryP95DurationMs > 5000) diagnostics.push({ severity: "warning", code: "TOOL_LATENCY_HOTSPOT", title: `${tool.tool} 尾延迟偏高`, detail: `普通调用 P95 为 ${tool.ordinaryP95DurationMs} ms，已排除任务等待耗时；建议检查远端读取或重复调用路径。`, tool: tool.tool });
        // 返回体过大会直接挤占模型上下文：给出「最大返回体」实证，而不是泛泛提示省 token。
        if (tool.maxOutputChars != null && tool.maxOutputChars >= input.payloadWarnChars) diagnostics.push({
            severity: "warning",
            code: "TOOL_PAYLOAD_HOTSPOT",
            title: `${tool.tool} 返回体过大`,
            detail: `最大一次返回约 ${tool.maxOutputChars.toLocaleString("en-US")} 字符（≈${Math.round(tool.maxOutputChars / 4).toLocaleString("en-US")} tokens，估算），均值约 ${(tool.averageOutputChars ?? 0).toLocaleString("en-US")} 字符。单次调用即可挤占可观的模型上下文，建议改用更小的返回体或摘要型工具。`,
            tool: tool.tool,
        });
    }
    if (input.oversizedCalls > 0) diagnostics.push({
        severity: input.oversizedCalls >= 10 ? "error" : "warning",
        code: "OVERSIZED_PAYLOAD_CALLS",
        title: "存在超大 MCP 返回体",
        detail: `累计 ${input.oversizedCalls} 次调用返回超过 ${input.payloadWarnChars.toLocaleString("en-US")} 字符；这类工具一次调用就可能挤爆模型上下文，优先改用摘要型替代工具。`,
    });
    const taskOutcomes = new Map<string, { total: number; failed: number }>();
    for (const outcome of input.taskOutcomes) {
        const metric = taskOutcomes.get(outcome.tool) || { total: 0, failed: 0 };
        if (!["queued", "running"].includes(outcome.status)) metric.total += outcome.count;
        if (["failed", "cancelled", "missing"].includes(outcome.status)) metric.failed += outcome.count;
        taskOutcomes.set(outcome.tool, metric);
    }
    for (const [tool, metric] of taskOutcomes) {
        if (metric.total >= 3 && metric.failed / metric.total >= 0.2) diagnostics.push({ severity: "warning", code: "TASK_OUTCOME_HOTSPOT", title: `${tool} 后续任务失败率偏高`, detail: `${metric.total} 个已结束任务中有 ${metric.failed} 个失败、取消或丢失；工具调用成功不代表生成结果成功，应优先检查执行器和任务回写。`, tool });
    }
    if (input.recoverySuggested >= 3 && input.recoveryFollowed === 0) diagnostics.push({ severity: "warning", code: "LOW_RECOVERY_RATE", title: "没有观察到恢复建议被采纳", detail: `${input.recoverySuggested} 次恢复建议在同一会话的相邻终态调用中没有采纳样本；请检查调用指引、会话连续性或客户端是否中断。` });
    else if (input.recoveryFollowed >= 3 && input.recoverySucceeded / input.recoveryFollowed < 0.5) diagnostics.push({ severity: "warning", code: "LOW_RECOVERY_RATE", title: "已采纳恢复建议成功率偏低", detail: `${input.recoveryFollowed} 次被采纳的恢复建议中仅 ${input.recoverySucceeded} 次成功，应调整 suggestedAction 或工具参数说明。` });
    if (!diagnostics.length) diagnostics.push({ severity: "success", code: "HEALTHY", title: "当前 MCP 调用健康", detail: `已完成 ${input.completed} 次调用，未发现明显失败热点、未闭合调用或高尾延迟。` });
    return diagnostics;
}

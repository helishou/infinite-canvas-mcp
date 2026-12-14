/** In-memory ring of recent slow-operation warnings; no payloads, entity IDs or credentials. */
export type SlowOperationRecord = {
    at: string;
    message: string;
    operation?: string;
    outcome?: string;
    durationMs?: number;
    firstByteMs?: number;
    elapsedMs?: number;
    maxDelayMs?: number;
    cpuPercent?: number;
    eventLoopUtilization?: number;
};

const MAX_RECORDS = 50;
let records: SlowOperationRecord[] = [];

type WarningLogger = { warn: (message: string, details?: Record<string, unknown>) => unknown };

function pickNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;
}

export function recordSlowWarning(message: string, details: Record<string, unknown> = {}) {
    if (!message.startsWith("slow-operation-")) return;
    const record: SlowOperationRecord = {
        at: new Date().toISOString(),
        message,
        operation: typeof details.operation === "string" ? details.operation : undefined,
        outcome: typeof details.outcome === "string" ? details.outcome : undefined,
        durationMs: pickNumber(details.durationMs),
        firstByteMs: pickNumber(details.firstByteMs),
        elapsedMs: pickNumber(details.elapsedMs),
        maxDelayMs: pickNumber(details.maxDelayMs),
        cpuPercent: pickNumber(details.cpuPercent),
        eventLoopUtilization: typeof details.eventLoopUtilization === "number" ? details.eventLoopUtilization : undefined,
    };
    records.push(record);
    if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
}

/** Wrap an existing logger so both HTTP telemetry and the event-loop monitor feed the same ring. */
export function withSlowDiagnostics(logger: WarningLogger): WarningLogger {
    return {
        warn(message, details) {
            recordSlowWarning(message, details);
            return logger.warn(message, details);
        },
    };
}

export function recentSlowOperations(): SlowOperationRecord[] {
    return records.map((record) => ({ ...record }));
}

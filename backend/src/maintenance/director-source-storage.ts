import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE } from "../config.js";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { createDatabaseSnapshot } from "../database-snapshots.js";
import { buildDirectorSourceStorageReport, readDirectorSourceCandidate } from "./director-source-report.js";

type Args = {
    apply: boolean; rollback: boolean; kind?: "episode" | "canvas"; id?: string;
    expectedRevision?: number; expectedCanvasRevision?: number | null; operationId?: string; sourceFile?: string; recoveryOut?: string; candidateOut?: string;
};
function parseNumber(name: string, value: string, minimum = 0) {
    if (value === undefined || value === null || value === "" || value.startsWith("--")) throw new Error(`${name} 缺少值`);
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < minimum) throw new Error(`${name} 必须是不小于 ${minimum} 的整数`);
    return number;
}
function parseArgs(values: string[]): Args {
    const result: Args = { apply: false, rollback: false };
    for (let i = 0; i < values.length; i++) {
        const arg = values[i];
        if (arg === "--apply") { if (result.apply) throw new Error("重复参数 --apply"); result.apply = true; }
        else if (arg === "--rollback") { if (result.rollback) throw new Error("重复参数 --rollback"); result.rollback = true; }
        else if (arg === "--inspect" || arg === "--rehearse") { /* explicit read-only mode */ }
        else if (["--kind", "--id", "--expected-revision", "--expected-canvas-revision", "--operation-id", "--source-file", "--recovery-out", "--candidate-out"].includes(arg)) {
            const value = values[++i]; if (!value || value.startsWith("--")) throw new Error(`${arg} 缺少值`);
            if (arg === "--kind") { if (value !== "episode" && value !== "canvas") throw new Error("--kind 只能是 episode 或 canvas"); result.kind = value; }
            if (arg === "--id") result.id = value;
            if (arg === "--expected-revision") result.expectedRevision = parseNumber(arg, value);
            if (arg === "--expected-canvas-revision") result.expectedCanvasRevision = value === "none" ? null : parseNumber(arg, value);
            if (arg === "--operation-id") result.operationId = value;
            if (arg === "--source-file") result.sourceFile = path.resolve(value);
            if (arg === "--candidate-out") result.candidateOut = path.resolve(value);
            if (arg === "--recovery-out") result.recoveryOut = path.resolve(value);
        } else throw new Error(`未知参数: ${arg}`);
    }
    if (result.apply && result.rollback) throw new Error("--apply 与 --rollback 不能同时使用");
    if (result.rollback && (!result.kind || !result.id || !result.operationId)) throw new Error("--rollback 需要 --kind、--id 和 --operation-id");
    if (result.apply && (!result.kind || !result.id || result.expectedRevision === undefined || result.expectedCanvasRevision === undefined || !result.operationId)) throw new Error("--apply 需要 --kind、--id、--expected-revision、--expected-canvas-revision（未关联画布时传 none）和 --operation-id");
    if (result.sourceFile && !result.apply) throw new Error("--source-file 只允许与 --apply 一起使用");
    if (result.recoveryOut && !result.rollback) throw new Error("--recovery-out 只允许与 --rollback 一起使用");
    if (result.expectedCanvasRevision !== undefined && !result.apply) throw new Error("--expected-canvas-revision 只允许与 --apply 一起使用");
    if (result.candidateOut && (result.apply || result.rollback || !result.kind || !result.id)) throw new Error("--candidate-out 只在只读模式使用，需要 --kind 和 --id");
    return result;
}

function backupDatabase(file: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const db = new DatabaseSync(file);
    let target: string;
    try { target = createDatabaseSnapshot(db, file, `director-source-${stamp}`, ".bak"); }
    finally { db.close(); }
    if (!fs.existsSync(target) || fs.statSync(target).size === 0) throw new Error("SQLite 一致性备份未生成，拒绝维护写入");
    const check = new DatabaseSync(target, { readOnly: true });
    try {
        const rows = check.prepare("PRAGMA quick_check").all();
        if (rows.length !== 1 || rows[0]?.quick_check !== "ok") throw new Error("SQLite 一致性备份未通过 quick_check");
    } finally { check.close(); }
    return target;
}

function writeRecoveryCopy(args: Args, rollback: any) {
    const safe = String(args.id || "owner").replace(/[^a-zA-Z0-9._-]/g, "_");
    const operation = String(args.operationId).replace(/[^a-zA-Z0-9._-]/g, "_");
    const target = args.recoveryOut || path.join(path.dirname(DB_FILE), "recovery-copies", `director-source-${args.kind}-${safe}-${operation}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({
        kind: "director-source-recovery-copy", createdAt: new Date().toISOString(),
        operationId: args.operationId, ownerKind: args.kind, ownerId: args.id,
        reason: rollback.reason, productionChanged: rollback.productionChanged, canvasChanged: rollback.canvasChanged,
        recovery: rollback.recovery,
    }, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return target;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(DB_FILE)) throw new Error(`数据库不存在，拒绝创建空库: ${DB_FILE}`);
    if (!args.apply && !args.rollback) {
        // Read-only rehearsal: classification + diff report, never writes.
        const report = buildDirectorSourceStorageReport(DB_FILE);
        if (args.candidateOut) {
            const owner = report.owners.find(owner => owner.kind === args.kind && owner.id === args.id);
            if (owner?.disposition !== "needs_prepared_v2_source") throw new Error("所选制作稿不是可提取候选的旧稿");
            const candidate = readDirectorSourceCandidate(DB_FILE, args.kind!, args.id!);
            if (!candidate.source) throw new Error(`旧稿需要人工迁移: ${candidate.blockers.join("; ")}`);
            fs.writeFileSync(args.candidateOut, JSON.stringify(candidate.source, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
            console.log(JSON.stringify({ dryRun: true, candidateFile: args.candidateOut, owner }, null, 2));
        } else console.log(JSON.stringify(report, null, 2));
        return;
    }
    if (args.rollback) {
        const db = new BackendDatabase(DB_FILE);
        try {
            const service = new EpisodeProductionService(db, undefined, undefined, args.kind === "canvas");
            const rollback = service.rollbackDirectorSourceStorage(args.id!, args.operationId!);
            if (rollback.mode === "recovery_copy") {
                const recoveryFile = writeRecoveryCopy(args, rollback);
                console.log(JSON.stringify({
                    ok: true, dryRun: false, mode: rollback.mode, operationId: rollback.operationId, reason: rollback.reason,
                    productionChanged: rollback.productionChanged, canvasChanged: rollback.canvasChanged,
                    conflicts: { draft: rollback.recovery.draft.conflicts.length, published: rollback.recovery.published.conflicts.length, canvas: rollback.recovery.canvas.conflicts.length },
                    restoredPaths: { draft: rollback.recovery.draft.restoredPaths.length, published: rollback.recovery.published.restoredPaths.length, canvas: rollback.recovery.canvas.restoredPaths.length },
                    recoveryFile,
                    note: "未覆盖当前数据；已生成可对照恢复副本，仅无冲突差异写入副本。",
                }, null, 2));
            } else console.log(JSON.stringify({ dryRun: false, ...rollback }, null, 2));
        } finally { db.close(); }
        return;
    }
    const backup = backupDatabase(DB_FILE);
    const db = new BackendDatabase(DB_FILE);
    try {
        const service = new EpisodeProductionService(db, undefined, undefined, args.kind === "canvas");
        const source = args.sourceFile ? JSON.parse(fs.readFileSync(args.sourceFile, "utf8")) as Record<string, unknown> : undefined;
        const result = await service.migrateDirectorSourceStorage(args.id!, {
            operationId: args.operationId!, expectedRevision: args.expectedRevision!,
            ...(args.expectedCanvasRevision !== undefined ? { expectedCanvasRevision: args.expectedCanvasRevision } : {}),
            ...(source ? { source } : {}),
        });
        const readback = service.readbackDirectorSourceStorage(args.id!);
        console.log(JSON.stringify({
            ok: true, dryRun: false, backup,
            migrationMode: (result as any).migrationMode || null,
            revision: result.revision, replayed: Boolean((result as any).replayed),
            readback,
            result,
        }, null, 2));
    } finally { db.close(); }
}

main().catch(error => { console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)); process.exitCode = 1; });

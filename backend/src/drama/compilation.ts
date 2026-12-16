import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { Worker } from "node:worker_threads";
import type { CompilationWorkerInputs, CompilationWorkerReply, CompilationWorkerResults } from "@basketikun/canvas-agent/drama/compilation-worker";
import { compileAchengDirector, resolveAchengEngine, achengEngineIdentity } from "@basketikun/canvas-agent/skills/acheng";
import { blocksCompilationDiagnostic, canonicalProduction, directorProductionSchema, isGlobalCompilationBlocker, isSubjectPromptAssembly, type DirectorProduction, type ProductionDiagnostic } from "@basketikun/canvas-agent/drama/production-contract";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import { applyTargetCompileBlocks, compilationOutcome, hasBlockingArtifactDiagnostics, type CompilationOutput } from "./compilation-outcome.js";
import { continuityTargetBlockers } from "./continuity-reports.js";
import { WorkPool } from "@basketikun/canvas-agent/agent/production";
import { compilationScopeInput, currentCompilationArtifact, preserveCompilationProvenance, scopedCompilerInput, type CompilationScope } from "@basketikun/canvas-agent/drama/compilation-scope";

const hash = (value: unknown) => crypto.createHash("sha256").update(canonicalProduction(value)).digest("hex");
/**
 * A frozen compilation may be applied only while the authored input and the runtime
 * captured for this request still match. The saved draft keeps the engine stamp of the
 * last applied compilation until an apply succeeds, so comparing that stamp would
 * invalidate the first compile after any compiler activation; compare the runtime in
 * the freshly resolved input instead. A runtime switched while the job runs still
 * blocks, because the worker would not have used the engine frozen into the packet.
 */
export function compilationInputsUnchanged(
    identity: { engineRuntimeId: string; compilerInputFingerprint: string; baselineHash: string; scope?: CompilationScope; scopeHash?: string | undefined },
    latest: { director?: DirectorProduction; input?: DirectorProduction; manifestHash: string; activeRuntimeId?: string },
) {
    if (!latest.director || !latest.input) return false;
    if (latest.input.engine.runtimeId !== identity.engineRuntimeId) return false;
    if (latest.activeRuntimeId && latest.activeRuntimeId !== identity.engineRuntimeId) return false;
    if (latest.manifestHash !== identity.compilerInputFingerprint) return false;
    return identity.scope
        ? compilationScopeInput(latest.input, identity.scope).inputHash === identity.scopeHash
        : hash(latest.director) === identity.baselineHash;
}
type Compiler = typeof compileAchengDirector;
type MaterialItem = { digest: string; file: string };
type CompilationJob = { operationId: string; owner: string; id: string; expectedRevision: number; requestHash: string; requestFingerprint?: string; baselineHash: string; preparedId: string; director: DirectorProduction; references: Record<string, string>; referenceDigests?: Record<string, string>; scope?: CompilationScope; scopeHash?: string; compilerInputFingerprint?: string; reusedFromOperationId?: string; status: "queued" | "running" | "succeeded" | "blocked" | "failed" | "interrupted"; diagnostics: ProductionDiagnostic[]; result?: any; continuityReceipt?: any; application?: any; applyOnSuccess?: boolean; applyStatus?: "pending" | "applied" | "failed"; timingsMs?: Record<string, number>; createdAt: string };
/**
 * 编译并发：一次编辑会为每个受影响 Clip 排一个编译任务，串行 3 路时 18 段要排 6 轮。
 * 编译跑在独立 worker 线程里（CPU 密集，主线程不受影响），按核数放开到 6 路；
 * 每个 worker 会加载一次编译器并持有整份源稿快照，所以上限压在 6，避免内存尖峰。
 * 可用 PRODUCTION_COMPILE_CONCURRENCY 覆盖（1–12）。
 */
const compilerConcurrency = (() => {
    const override = Number(process.env.PRODUCTION_COMPILE_CONCURRENCY);
    if (Number.isInteger(override) && override >= 1 && override <= 12) return override;
    const cores = os.availableParallelism?.() ?? os.cpus().length;
    return Math.max(3, Math.min(6, cores - 2));
})();
const compilerPool = new WorkPool(compilerConcurrency);
function schedule(work: () => Promise<void>) {
    void compilerPool.submit(work).catch(error => console.error("COMPILATION_RECEIPT_WRITE_FAILED", error instanceof Error ? error.name : "Error"));
}
const activeJobs = new Set<string>();
let activeApplyValidations = 0;
export const productionCompilationBusy = () => activeJobs.size > 0 || activeApplyValidations > 0;
type CompilationAlias = { operationId: string; owner: string; id: string; expectedRevision: number; requestHash: string; requestFingerprint?: string; compilerInputFingerprint: string; reusedFromOperationId: string; createdAt: string };

function sha256File(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const digest = crypto.createHash("sha256");
        const stream = fs.createReadStream(file);
        stream.on("data", chunk => digest.update(chunk));
        stream.once("error", reject);
        stream.once("end", () => resolve(digest.digest("hex")));
    });
}

/**
 * 素材摘要在同一次编译里会被算两遍（collectMaterial + 编译后的输入清单校验），
 * 多个片段又会重复算同一批参考图。归档媒体写入后内容不变，按「路径 + 大小 + mtime」
 * 缓存结果即可，文件一旦改动大小或 mtime 就会失效重算。
 */
const MEDIA_DIGEST_CACHE_MAX = 8192;
const mediaDigestCache = new Map<string, { size: number; mtimeMs: number; digest: string }>();
/**
 * 同一批片段并发编译时，多个任务会同时发现缓存未命中、同时开始算同一份文件（缓存击穿）。
 * 按路径合并成同一个 Promise，让并发的首个任务之外的人直接等结果。
 */
const mediaDigestInflight = new Map<string, { size: number; mtimeMs: number; task: Promise<string> }>();

async function sha256FileCached(file: string): Promise<string> {
    const key = path.resolve(file);
    const stat = await fs.promises.stat(key);
    const hit = mediaDigestCache.get(key);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.digest;
    const inflight = mediaDigestInflight.get(key);
    if (inflight && inflight.size === stat.size && inflight.mtimeMs === stat.mtimeMs) return inflight.task;
    const task = sha256File(key).then(digest => {
        if (mediaDigestCache.size >= MEDIA_DIGEST_CACHE_MAX) mediaDigestCache.clear();
        mediaDigestCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, digest });
        return digest;
    }).finally(() => {
        if (mediaDigestInflight.get(key)?.task === task) mediaDigestInflight.delete(key);
    });
    mediaDigestInflight.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, task });
    return task;
}

const workerUrl = new URL(import.meta.resolve("@basketikun/canvas-agent/drama/compilation-worker"));
const workerNames = { manifest: "输入清单", preflight: "预检", compile: "编译" };

/** SQLite holds frozen compiler packets; only the existing ops transaction edits production. */
export class ProductionCompilationService {
    onSettled?: (id: string) => void;
    private readonly cancelledJobs = new Set<string>();
    private readonly workers = new Map<string, Worker>();
    constructor(private service: EpisodeProductionService, private root: string, private compiler: Compiler = compileAchengDirector) {}

    private database() { return (this.service as any).storageDatabase?.(); }
    private encode(value: unknown) { return gzipSync(Buffer.from(JSON.stringify(value), "utf8")); }
    private decode<T>(value: unknown): T {
        if (!value) throw new Error("编译记录缺少持久化数据");
        return JSON.parse(gunzipSync(Buffer.from(value as Uint8Array)).toString("utf8")) as T;
    }
    private jobKey(owner: string, operationId: string) { return `${owner}\0${operationId}`; }
    private mapPersistentMediaPaths<T>(value: T, direction: "store" | "load"): T {
        const service = this.service as any;
        const visit = (item: any): any => {
            if (Array.isArray(item)) return item.map(visit);
            if (!item || typeof item !== "object") {
                if (typeof item !== "string") return item;
                if (direction === "store" && path.isAbsolute(item)) {
                    const storageKey = service.mediaStorageKeyForPath?.(item);
                    return storageKey ? `storage-key://${storageKey}` : item;
                }
                if (direction === "load" && item.startsWith("storage-key://")) return service.mediaPathForStorageKey?.(item.slice("storage-key://".length)) || item;
                return item;
            }
            const out: Record<string, unknown> = {};
            for (const [key, child] of Object.entries(item)) {
                if (direction === "store" && key === "references" && child && typeof child === "object" && !Array.isArray(child)) {
                    out[key] = Object.fromEntries(Object.entries(child as Record<string, unknown>).map(([identity, file]) => {
                        const storageKey = typeof file === "string" && path.isAbsolute(file) ? service.mediaStorageKeyForPath?.(file) : undefined;
                        return [identity, storageKey ? `storage-key://${storageKey}` : visit(file)];
                    }));
                } else out[key] = visit(child);
            }
            return out;
        };
        return visit(value);
    }
    private stabilizeCompiledDirector(value: DirectorProduction): DirectorProduction {
        const director = this.mapPersistentMediaPaths(value, "store");
        const unresolved: string[] = [];
        const inspect = (item: any, at = "director.source") => {
            if (Array.isArray(item)) return item.forEach((child, index) => inspect(child, `${at}[${index}]`));
            if (!item || typeof item !== "object") return;
            for (const [key, child] of Object.entries(item)) {
                if (["file", "approved_file"].includes(key) && typeof child === "string" && path.isAbsolute(child)) unresolved.push(`${at}.${key}`);
                else inspect(child, `${at}.${key}`);
            }
        };
        inspect(director.source);
        if (this.database() && unresolved.length) throw Object.assign(new Error(`编译产物仍含未登记的绝对媒体路径：${unresolved.join(", ")}`), { code: "COMPILATION_MEDIA_NOT_ARCHIVED" });
        const sourceChanged = hash(value.source) !== hash(director.source);
        const sourceHash = sourceChanged ? hash(director.source) : value.sourceHash;
        director.sourceHash = sourceHash;
        if (sourceChanged) for (const artifact of director.artifacts) {
            artifact.sourceHash = sourceHash;
            artifact.receipt = { ...artifact.receipt, sourceHash,
                ...(artifact.receipt.sourceMap ? { sourceMap: { ...artifact.receipt.sourceMap, sourceHash } } : {}),
                ...(artifact.receipt.compilationScope ? { compilationScope: { ...artifact.receipt.compilationScope, projectedSourceHash: sourceHash } } : {}) };
        }
        if (sourceChanged && director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash };
        return director;
    }

    private compilationDirector(input: DirectorProduction) {
        const director = directorProductionSchema.parse(structuredClone(input));
        preserveCompilationProvenance(director);
        if (this.compiler === compileAchengDirector) {
            const runtime = resolveAchengEngine();
            if (isSubjectPromptAssembly(director.source) && !((runtime.sourceContract as any)?.promptAssemblyVersions || []).includes(2)) {
                throw Object.assign(new Error("当前激活的 Acheng 编译器尚未支持 Subject Prompt v2；源稿已保存，尚未生成或同步 Prompt。"), { code: "SUBJECT_PROMPT_COMPILER_UNSUPPORTED" });
            }
            // Runtime metadata records the compiler used for this request. It is
            // refreshed on every compile and never selects future compiler code.
            director.engine = achengEngineIdentity(runtime);
        }
        return director;
    }

    /** Add the selected canvas image only to this compiler copy. The authored source keeps the node ID; compiled artifacts freeze its exact media binding. */
    private bindCanvasStyleAnchor(id: string, director: DirectorProduction) {
        const anchor = this.service.canvasStyleAnchorInput(id, director);
        if (!anchor) return director;
        const plans = new Map((Array.isArray(director.source.asset_plan) ? director.source.asset_plan : [])
            .filter(item => item && typeof item === "object").map((item: any) => [String(item.asset_id || item.id || ""), item]));
        for (const card of (Array.isArray(director.source.asset_cards) ? director.source.asset_cards : []).filter(item => item && typeof item === "object") as Array<Record<string, any>>) {
            const targetId = String(card.id || "");
            if (!targetId || String(plans.get(targetId)?.kind || plans.get(targetId)?.asset_type || "").toLowerCase() === "style") continue;
            const references = (Array.isArray(card.references) ? card.references : []).filter((ref: Record<string, any>) => ref && typeof ref === "object" && ref.canvas_style_anchor !== true);
            const image = references.reduce((max: number, ref: Record<string, any>) => Math.max(max, Number.isInteger(Number(ref.image)) ? Number(ref.image) : 0), 0) + 1;
            references.push({
                image,
                label: "CANVAS_STYLE_ANCHOR",
                role: "style",
                subject: "the visual rendering style",
                preserve: "medium, linework, palette, shading, and material response",
                exclude: "identity, pose, objects, composition, background, and exact lighting",
                file: anchor.filePath,
                sha256: anchor.sha256,
                canvas_style_anchor: true,
                canvas_node_id: anchor.nodeId,
                canvas_storage_key: anchor.storageKey,
            });
            card.references = references;
            card.reference_policy = "required";
        }
        return director;
    }

    private jobFile(operationId: string) { return path.join(this.root, "operations", hash(operationId) + ".json"); }
    private saveJob(job: CompilationJob | CompilationAlias, packet?: unknown, clearPacket = false) {
        const db = this.database();
        if (db) {
            const director = "director" in job ? job.director : undefined;
            const persistedJob = this.mapPersistentMediaPaths(job, "store");
            const persistedPacket = packet === undefined ? undefined : this.mapPersistentMediaPaths(packet, "store");
            const now = new Date().toISOString();
            db.db.prepare(`INSERT INTO production_compilation_jobs
                (owner, operation_id, prepared_id, status, expected_revision, source_hash, engine_runtime_id, compiler_hash, packet_gzip, packet_hash, job_gzip, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(owner, operation_id) DO UPDATE SET prepared_id=excluded.prepared_id,status=excluded.status,
                expected_revision=excluded.expected_revision,source_hash=excluded.source_hash,engine_runtime_id=excluded.engine_runtime_id,
                compiler_hash=excluded.compiler_hash,packet_gzip=CASE WHEN ? THEN NULL ELSE COALESCE(excluded.packet_gzip,production_compilation_jobs.packet_gzip) END,
                packet_hash=CASE WHEN ? THEN NULL ELSE COALESCE(excluded.packet_hash,production_compilation_jobs.packet_hash) END,
                job_gzip=excluded.job_gzip,updated_at=excluded.updated_at`).run(
                job.owner, job.operationId, "preparedId" in job ? job.preparedId : null, "status" in job ? job.status : "blocked",
                job.expectedRevision, director?.sourceHash || ("result" in job ? job.result?.sourceHash : null) || null,
                director?.engine?.runtimeId || null, director?.engine?.compilerHash || null, persistedPacket === undefined ? null : this.encode(persistedPacket),
                persistedPacket === undefined ? null : hash(persistedPacket), this.encode(persistedJob), now, now, clearPacket ? 1 : 0, clearPacket ? 1 : 0);
            return;
        }
        const file = this.jobFile(job.operationId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temporary = `${file}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(job), "utf8"); fs.renameSync(temporary, file);
        if ("director" in job && this.reusableBlock(job)) {
            const index = path.join(this.root, "blocked-inputs", job.compilerInputFingerprint! + ".json");
            fs.mkdirSync(path.dirname(index), { recursive: true });
            const pending = `${index}.${crypto.randomUUID()}.tmp`;
            fs.writeFileSync(pending, JSON.stringify({ version: 1, operationId: job.operationId }), "utf8"); fs.renameSync(pending, index);
        }
    }
    private loadJob(operationId: string, owner?: string): CompilationJob | undefined {
        const db = this.database();
        if (db) {
            const rows = (owner
                ? db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE operation_id=? AND owner=?").all(operationId, owner)
                : db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE operation_id=? ORDER BY updated_at DESC").all(operationId)) as Array<{ job_gzip: Uint8Array }>;
            if (rows.length > 1 && !owner) throw new Error("编译 operationId 跨 owner 重复，无法安全解析");
            if (!rows.length) return undefined;
            const saved = this.mapPersistentMediaPaths(this.decode<CompilationJob | CompilationAlias>(rows[0].job_gzip), "load");
            if (!("director" in saved)) {
                const original = this.loadJob(saved.reusedFromOperationId, saved.owner);
                if (!original?.director || original.owner !== saved.owner || original.id !== saved.id || original.compilerInputFingerprint !== saved.compilerInputFingerprint || !this.reusableBlock(original)) throw new Error("INVALID_COMPILATION_ALIAS: 原阻塞回执不可恢复");
                return { ...original, ...saved };
            }
            return saved;
        }
        const file = this.jobFile(operationId);
        if (!fs.existsSync(file)) return undefined;
        const saved = JSON.parse(fs.readFileSync(file, "utf8")) as CompilationJob | CompilationAlias;
        if (!("director" in saved)) {
            const originalFile = this.jobFile(saved.reusedFromOperationId);
            const original = JSON.parse(fs.readFileSync(originalFile, "utf8")) as CompilationJob;
            if (!original.director || original.owner !== saved.owner || original.id !== saved.id || original.compilerInputFingerprint !== saved.compilerInputFingerprint || !this.reusableBlock(original)) throw new Error("INVALID_COMPILATION_ALIAS: 原阻塞回执不可恢复");
            return { ...original, ...saved };
        }
        return saved;
    }
    private loadPacket(preparedId: string, owner?: string, id?: string) {
        const db = this.database();
        if (db) {
            const row = db.db.prepare("SELECT owner, operation_id, packet_gzip, packet_hash FROM production_compilation_jobs WHERE prepared_id=?").get(preparedId) as { owner: string; operation_id: string; packet_gzip?: Uint8Array; packet_hash?: string } | undefined;
            if (!row?.packet_gzip) throw new Error("编译包不存在或已经完成应用归档");
            if (owner && row.owner !== owner) throw new Error("Compilation belongs to a different production");
            let storedPacket: any;
            try { storedPacket = this.decode<any>(row.packet_gzip); } catch { throw new Error("Frozen compilation bytes changed"); }
            if (!row.packet_hash || hash(storedPacket) !== row.packet_hash) throw new Error("Frozen compilation bytes changed");
            // resultHash covers the frozen, storage-key form written to SQLite.
            // Validate before expanding storage-key:// references to machine paths;
            // those runtime paths are intentionally not part of the persisted hash.
            if (!storedPacket.director || hash(storedPacket.director) !== storedPacket.resultHash) throw new Error("Frozen compilation bytes changed");
            const packet = this.mapPersistentMediaPaths(storedPacket, "load");
            if (id && packet.id !== id) throw new Error("编译包不存在或不属于当前制作对象");
            return packet;
        }
        const { packetHash, ...packet } = JSON.parse(fs.readFileSync(this.file(preparedId), "utf8"));
        if (hash(packet) !== packetHash) throw new Error("Frozen compilation bytes changed");
        if (!packet.director || hash(packet.director) !== packet.resultHash) throw new Error("Frozen compilation bytes changed");
        if (owner && packet.owner !== owner) throw new Error("Compilation belongs to a different production");
        if (id && packet.id !== id) throw new Error("编译包不存在或不属于当前制作对象");
        return packet;
    }
    private packetJob(preparedId: string) {
        const db = this.database();
        if (db) {
            const row = db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE prepared_id=?").get(preparedId) as { job_gzip: Uint8Array } | undefined;
            return row ? this.mapPersistentMediaPaths(this.decode<CompilationJob>(row.job_gzip), "load") : undefined;
        }
        const directory = path.join(this.root, "operations");
        if (!fs.existsSync(directory)) return undefined;
        for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".json"))) {
            const job = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) as CompilationJob;
            if (job.preparedId === preparedId) return job;
        }
        return undefined;
    }
    private workingDirectory(preparedId: string) {
        if (!/^[a-f0-9-]{36}$/i.test(preparedId)) throw new Error("Invalid compilation handle");
        return path.join(this.root, preparedId);
    }
    private markApplied(job: CompilationJob | undefined, receipt: any) {
        if (!job) return;
        const compact = { ...job, application: receipt, references: {}, referenceDigests: {}, director: { engine: job.director.engine, sourceHash: job.director.sourceHash, source: {}, artifacts: [] } as unknown as DirectorProduction };
        this.saveJob(compact, undefined, true);
    }
    private reusableBlock(job: CompilationJob) {
        const errors = job.diagnostics.filter(blocksCompilationDiagnostic);
        // A nonzero compiler exit with no artifacts also adds a generic no-output
        // diagnostic. Keep it in the receipt, but do not let that consequence
        // obscure otherwise fully located, deterministic source blockers.
        const noOutput = errors.filter(item => item.code === "COMPILER_EXITED_WITHOUT_OUTPUT");
        const generatedNoOutput = noOutput.length === 1 && noOutput[0].path === "compile.output" && !noOutput[0].origin
            && String(noOutput[0].message || "").startsWith("编译器以退出码 ")
            && Array.isArray(job.result?.targets) && job.result.targets.length === 0;
        const located = generatedNoOutput ? errors.filter(item => item !== noOutput[0]) : errors;
        return job.status === "blocked" && Boolean(job.compilerInputFingerprint) && located.length > 0
            && located.every(item => item.code === "PROMPT_EXTERNAL_CONTEXT" && item.origin === "source" && item.blocksCompilation === true && item.targetId && item.path && item.matchedText);
    }
    private blockedInput(id: string, owner: string, fingerprint: string) {
        const db = this.database();
        if (db) {
            const rows = db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE owner=? AND status='blocked'").all(owner) as Array<{ job_gzip: Uint8Array }>;
            for (const row of rows) {
                const job = this.mapPersistentMediaPaths(this.decode<CompilationJob | CompilationAlias>(row.job_gzip), "load");
                if ("director" in job && job.id === id && job.compilerInputFingerprint === fingerprint && this.reusableBlock(job)) return job;
            }
            return undefined;
        }
        const index = path.join(this.root, "blocked-inputs", fingerprint + ".json");
        if (!fs.existsSync(index)) return undefined;
        const entry = JSON.parse(fs.readFileSync(index, "utf8"));
        if (entry.version !== 1 || typeof entry.operationId !== "string") throw new Error("UNKNOWN_COMPILATION_INDEX: 未知阻塞索引，保留原文件");
        const job = this.loadJob(entry.operationId, owner);
        return job && !job.reusedFromOperationId && job.id === id && job.owner === owner && job.compilerInputFingerprint === fingerprint && this.reusableBlock(job) ? job : undefined;
    }
    private effectiveInput(id: string, director: DirectorProduction, scope?: CompilationScope) {
        const projection = scope ? compilationScopeInput(director, scope) : undefined;
        const targetIds = projection?.targetIds || this.compilationTargets(director);
        const reusable = this.reusableArtifacts(id, director, targetIds);
        const reusedIds = new Set(reusable.map(artifact => artifact.targetId));
        const pending = targetIds.filter(id => !reusedIds.has(id));
        // A full request still publishes all targets, but only stale outputs need
        // compiler work. Keep the request scope separate from this input projection.
        const incremental = pending.length > 0 && reusable.length > 0;
        const compileScope = incremental ? { ...scope, targetIds: pending, output: "selected" as const } : scope;
        const compileProjection = compileScope === scope ? projection : compileScope ? compilationScopeInput(director, compileScope) : undefined;
        return { projection, targetIds, reusable, reusedIds, incremental, cached: targetIds.length > 0 && !pending.length, input: compileProjection && compileScope ? scopedCompilerInput(compileProjection.director, compileScope) : director };
    }
    private async runWorker<K extends keyof CompilationWorkerInputs>(kind: K, data: CompilationWorkerInputs[K], key?: string) {
        const worker = new Worker(workerUrl, { workerData: { kind, data } });
        if (key) this.workers.set(key, worker);
        try {
            return await new Promise<CompilationWorkerResults[K]>((resolve, reject) => {
                worker.once("message", (reply: CompilationWorkerReply<K>) => {
                    if ("error" in reply) reject(new Error(reply.error));
                    else if ("blocked" in reply) reject(new ProductionValidationError(reply.blocked));
                    else resolve(reply.result);
                });
                worker.once("error", reject);
                // A settled promise ignores exit after delivery; termination without
                // a reply must also settle the job (including superseded workers).
                worker.once("exit", code => reject(new Error(`${workerNames[kind]}执行单元退出 (${code})`)));
            });
        } finally {
            if (key && this.workers.get(key) === worker) this.workers.delete(key);
        }
    }

    private manifestFingerprint(id: string, owner: string, director: DirectorProduction, scope: CompilationScope | undefined,
        effective: ReturnType<ProductionCompilationService["effectiveInput"]>, boundFiles: Record<string, string | undefined>, material: Map<string, MaterialItem>, workerKey?: string, includeResolvedSources = true) {
        const references = [...material].map(([identity, item]) => ({ identity, sha256: item.digest })).sort((a, b) => a.identity.localeCompare(b.identity));
        const digests = Object.fromEntries([...material.values()].map(item => [path.resolve(item.file), item.digest]));
        return this.runWorker("manifest", {
            owner, id, director, input: effective.input, boundFiles, digests, scope: scope || null, targets: effective.targetIds,
            reusable: effective.reusable.map(item => ({ targetId: item.targetId, sha256: item.sha256 })), references, includeResolvedSources,
        }, workerKey);
    }
    private async inputManifestFingerprint(id: string, owner: string, director: DirectorProduction, scope?: CompilationScope, workerKey?: string, inCompilerPool = false) {
        const calculate = async () => {
            const effective = this.effectiveInput(id, director, scope);
            const boundFiles = this.service.compilationReferenceFiles(id, effective.input);
            const material = await this.collectMaterial(boundFiles, effective.input);
            this.resolveArchivedMaterial(material);
            return (await this.manifestFingerprint(id, owner, director, scope, effective, boundFiles, material, workerKey, false)).fingerprint;
        };
        return inCompilerPool ? calculate() : compilerPool.submit(calculate);
    }
    getCompilation(id: string, owner: string, operationId: string, view: "status" | "targets" | "diagnostics" = "status", offset = 0, count?: number) {
        const job = this.loadJob(operationId, owner);
        if (!job || job.id !== id || job.owner !== owner) throw new Error("编译回执不存在或不属于当前制作对象");
        const kind = owner.includes("/canvas/") || owner === "canvas" ? "canvas" : owner.includes("/scenes/") || owner === "scene" ? "scene" : "episode";
        const application = job.application || this.applicationReceipt(job);
        const diagnostics = [...job.diagnostics];
        const genericScopedBlock = diagnostics.findIndex(item => item.code === "SCOPED_COMPILATION_HAS_NO_READY_OUTPUT" && !item.message?.includes("原因："));
        if (job.status === "blocked" && genericScopedBlock >= 0) {
            const packet = this.tryLoadPacket(job.preparedId, owner, id);
            const detail = packet && compilationOutcome(packet, job.scope).unusable;
            if (detail) diagnostics[genericScopedBlock] = detail;
        }
        const blocking = diagnostics.find(blocksCompilationDiagnostic)
            // Keep a useful explanation in the status response even when a compiler
            // failure was detected from its exit/artifact result rather than a diagnostic.
            || (job.status === "blocked" ? diagnostics.find(item => item.message?.trim()) : undefined);
        const blockingDiagnostic = blocking ? { code: blocking.code, path: blocking.path, targetId: blocking.targetId, shotId: blocking.shotId,
            origin: blocking.origin, matchedText: blocking.matchedText, blocksCompilation: blocking.blocksCompilation, message: blocking.message, nextAction: blocking.nextAction } : undefined;
        const statusDiagnostic = job.status === "blocked" && !blockingDiagnostic ? {
            code: "COMPILATION_OUTPUT_UNUSABLE",
            path: "compile.output",
            message: "这条编译记录没有保存具体诊断，暂时无法从回执确认阻塞原因。请查看对应的编译器日志。",
        } : undefined;
        const nextAction = job.status === "queued" || job.status === "running"
            ? { action: "wait", tool: "production_get_compilation", input: { kind, id, operationId }, message: "沿原 operationId 查询；不要换 ID 重提。" }
            : job.applyOnSuccess && job.applyStatus === "pending" ? { action: "wait", tool: "production_get_compilation", input: { kind, id, operationId }, message: "编译成功，Backend 正在自动应用；继续沿原 operationId 查 applyStatus，不要自行调用 apply。" }
            : job.applyOnSuccess && job.applyStatus === "failed" ? { action: "correct_source", tool: "production_compile", input: { kind, id }, message: "编译成功但自动应用失败；按 application 诊断修依赖后重新编译，不要对同一 preparedId 重试。" }
            : job.status === "succeeded" ? { action: application ? "read_run" : "review", tool: application ? "production_get_compilation" : "production_apply_compilation", input: { kind, id, ...(application ? { operationId } : { preparedId: job.preparedId }) }, message: application ? "编译已应用，读取原应用回执。" : "编译成功，应用 preparedId。" }
            : blocking?.nextAction || { action: "correct_source", message: "读取本次诊断并定位原因；确认输入或故障条件改变后再提交。" };
        const hasCompileNotice = job.diagnostics.length > 0;
        const base = { operationId, status: job.status, verdict: job.status === "blocked" ? "blocked" : hasCompileNotice ? "passed_with_warnings" : "passed", expectedRevision: job.expectedRevision, sourceHash: job.result?.sourceHash || job.director.sourceHash,
            engineRuntimeId: job.director.engine.runtimeId, compilerHash: job.director.engine.compilerHash,
            ...(job.compilerInputFingerprint ? { compilerInputFingerprint: job.compilerInputFingerprint } : {}),
            ...(job.reusedFromOperationId ? { reused: true, reusedFromOperationId: job.reusedFromOperationId } : {}),
            ...((blockingDiagnostic || statusDiagnostic) ? { blockingDiagnostic: blockingDiagnostic || statusDiagnostic } : {}), nextAction,
            ...(job.status === "succeeded" ? { preparedId: job.preparedId } : {}), ...(job.continuityReceipt ? { continuityReceipt: job.continuityReceipt } : {}),
            ...(job.applyStatus ? { applyStatus: job.applyStatus } : {}), application, mediaSubmitted: false };
        if (view === "status") return { ...base, diagnosticCount: diagnostics.length, targetCount: job.result?.targets?.length || 0 };
        const items = view === "diagnostics" ? diagnostics : job.result?.targets || [];
        if (!count) throw new Error("查询编译列表必须指定 pageSize");
        return { ...base, items: items.slice(offset, offset + count), total: items.length, nextOffset: offset + count < items.length ? offset + count : null };
    }
    private applicationReceipt(job: CompilationJob) {
        if (job.status !== "succeeded") return undefined;
        const committed = this.service.operationReceipt?.(job.id, `compilation:${job.preparedId}`);
        return committed ? { revision: committed.revision, sourceHash: committed.draft.director?.sourceHash, operationId: `compilation:${job.preparedId}`, referenceSync: committed.referenceSync, mediaSubmitted: false } : undefined;
    }
    /** Subject Prompt v2 的源稿不保存 Clip 帧窗与时长（由 Shot 派生）；全量编译必须经 scoped 投影补齐这些编译字段，
     *  否则引擎预检报「视频段落编译字段缺失」。范围=全部 Segment 时 apply 走合并回写，不改写人工源稿。 */
    private authoredScope(candidate: DirectorProduction, scope?: CompilationScope) {
        if (scope) return scope;
        if (!isSubjectPromptAssembly(candidate.source)) return undefined;
        const segments = Array.isArray(candidate.source.segments) ? candidate.source.segments : [];
        // A Segment's stable compilation target is always segment.id. It may carry a
        // reference asset_id after Subject media resolution, which must not replace the
        // Clip scope identity.
        const targetIds = segments.map(segment => String((segment as Record<string, any>).id || "")).filter(Boolean);
        return targetIds.length ? { targetIds } : undefined;
    }

    private assertUnlockedTargets(director: DirectorProduction, scope?: CompilationScope) {
        const segments = Array.isArray(director.source.segments) ? director.source.segments : [];
        if (!segments.some(segment => segment.locked === true)) return;
        // Resolve scene and Shot selectors to their actual outputs; a sibling's
        // lock must not block this request, nor can a Shot bypass its Clip lock.
        const requested = scope && new Set(compilationScopeInput(director, scope).targetIds);
        const locked = segments.filter(segment => segment.locked === true && (!requested || requested.has(String(segment.id || ""))));
        if (!locked.length) return;
        throw new ProductionValidationError(locked.map(segment => {
            const targetId = String(segment.id || "");
            return { code: "CLIP_LOCKED", path: `director.source.segments.${targetId}.locked`, targetId,
                message: `Clip ${targetId} 已锁定，Backend 拒绝编译。`, severity: "error" };
        }));
    }

    /** Read-only, shared by preflight and enqueue. Replay is resolved before
     * this check: an old operation's receipt must survive subsequent edits. */
    private compilationRequest(id: string, expectedRevision: number, candidate?: DirectorProduction, requested?: CompilationScope) {
        const current = this.service.get(id);
        if (expectedRevision > current.revision) throw new ProductionConflictError(current);
        const baseline = current.draft.director;
        if (!baseline) throw new Error("COMPILE_STAGE_NOT_READY: 请先保存正式导演源稿");
        if (candidate && current.revision !== expectedRevision && hash(candidate) !== hash(baseline)) throw new ProductionConflictError(current);
        const source = candidate || baseline;
        const scope = this.authoredScope(source, requested);
        this.assertUnlockedTargets(baseline, scope);
        if (candidate) this.assertUnlockedTargets(candidate, scope);
        const diagnostics: ProductionDiagnostic[] = [];
        const director = this.bindCanvasStyleAnchor(id, this.service.resolveSubjectPictureInputs(
            id, this.compilationDirector(source), scope?.targetIds, true, undefined, diagnostics));
        if (scope && this.compiler === compileAchengDirector && !resolveAchengEngine().sourceContract?.scopedCompilation) throw new Error("SCOPED_COMPILATION_UNSUPPORTED: 当前激活引擎不支持按场次编译，请更新本机引擎");
        return { revision: current.revision, baseline, director, scope, diagnostics };
    }

    enqueue(id: string, owner: string, operationId: string, expectedRevision: number, candidate?: DirectorProduction, scope?: CompilationScope, applyOnSuccess = false) {
        const started = performance.now();
        const requestFingerprint = hash({ id, owner, expectedRevision, candidate: candidate ?? null, scope: scope ?? null });
        const prior = this.loadJob(operationId, owner);
        if (prior) {
            const sameRequest = prior.requestFingerprint
                ? prior.requestFingerprint === requestFingerprint
                : prior.id === id && prior.owner === owner && prior.expectedRevision === expectedRevision &&
                    (!candidate && !scope || prior.requestHash === hash({ id, owner, expectedRevision, candidate, scope: prior.scope }));
            if (!sameRequest) throw new Error("IDEMPOTENCY_CONFLICT: operationId 已用于不同编译请求");
            return { ...this.getCompilation(id, owner, operationId), replayed: true };
        }
        const request = this.compilationRequest(id, expectedRevision, candidate, scope);
        const { director, diagnostics, baseline, revision } = request;
        scope = request.scope;
        const effective = this.effectiveInput(id, director, scope);
        const boundFiles = this.service.compilationReferenceFiles(id, effective.input);
        const referenceDigests = this.captureReferenceDigests(boundFiles, effective.input, director);
        const preparedId = crypto.randomUUID();
        const job: CompilationJob = { operationId, owner, id, expectedRevision: revision, requestHash: requestFingerprint, requestFingerprint,
            baselineHash: hash(baseline), preparedId, director: structuredClone(director), references: {}, referenceDigests, scope,
            status: "queued", diagnostics,
            ...(applyOnSuccess ? { applyOnSuccess: true } : {}),
            timingsMs: { enqueuePrepareMs: performance.now() - started }, createdAt: new Date().toISOString() };
        this.saveJob(job); this.scheduleJob(job);
        return this.getCompilation(id, owner, operationId);
    }

    /** Stop an obsolete queued or running compile while preserving its durable receipt. */
    cancel(id: string, owner: string, operationId: string) {
        const job = this.loadJob(operationId, owner);
        if (!job || job.owner !== owner || job.id !== id || !["queued", "running"].includes(job.status)) return false;
        const key = this.jobKey(owner, operationId);
        this.cancelledJobs.add(key);
        this.workers.get(key)?.terminate();
        job.status = "interrupted";
        job.diagnostics = [...job.diagnostics, { code: "COMPILATION_SUPERSEDED", path: "compile", message: "目标输入已更新，旧编译已替代。", severity: "warning" }];
        this.saveJob(job);
        return true;
    }
    async preflight(id: string, expectedRevision: number, candidate?: DirectorProduction, requested?: CompilationScope) {
        const { director, baseline, diagnostics, scope, revision } = this.compilationRequest(id, expectedRevision, candidate, requested);
        const projection = scope && compilationScopeInput(director, scope);
        const input = projection && scope ? scopedCompilerInput(projection.director, scope) : director;
        const references = this.service.compilationReferenceFiles(id, input);
        const result = await this.runWorker("preflight", { director: input, references });
        const latest = this.service.get(id);
        const saved = latest.draft.director;
        if (!saved) throw new ProductionConflictError(latest);
        const active = this.compilationDirector(saved);
        if (active.engine.runtimeId !== director.engine.runtimeId) throw new ProductionConflictError(latest);
        if (scope && projection) {
            const resolved = this.bindCanvasStyleAnchor(id, this.service.resolveSubjectPictureInputs(id, active, scope.targetIds, true, undefined, []));
            if (compilationScopeInput(resolved, scope).inputHash !== projection.inputHash) throw new ProductionConflictError(latest);
        } else if (hash(saved) !== hash(baseline)) throw new ProductionConflictError(latest);
        return { ...result, diagnostics: [...diagnostics, ...result.diagnostics], revision, scope: requested };
    }
    private *unfinishedJobs(owner: string): Iterable<CompilationJob | CompilationAlias> {
        const db = this.database();
        if (db) {
            // Completed packets may be large and are never candidates for recovery.
            const rows = db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE owner=? AND status IN ('queued','running') ORDER BY created_at").all(owner) as Array<{ job_gzip: Uint8Array }>;
            for (const row of rows) yield this.mapPersistentMediaPaths(this.decode<CompilationJob | CompilationAlias>(row.job_gzip), "load");
            return;
        }
        const directory = path.join(this.root, "operations");
        if (!fs.existsSync(directory)) return;
        for (const name of fs.readdirSync(directory)) {
            if (name.endsWith(".json")) yield JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
        }
    }

    recover(owner: string) {
        for (const job of this.unfinishedJobs(owner)) {
            if (!("director" in job) || job.owner !== owner || activeJobs.has(this.jobKey(owner, job.operationId))) continue;
            if (job.status === "queued") { this.scheduleJob(job); continue; }
            if (job.status !== "running") continue;
            const packet = this.tryLoadPacket(job.preparedId, owner, job.id);
            if (packet) this.finishPacket(job, packet);
            else {
                const invalid = !this.database() && fs.existsSync(this.file(job.preparedId));
                job.status = "interrupted";
                job.diagnostics = [invalid
                    ? { code: "INVALID_COMPILATION_PACKET", path: "compile", severity: "error", message: "恢复的编译包完整性校验失败" }
                    : { code: "COMPILATION_INTERRUPTED", path: "compile", severity: "error", message: "服务重启中断编译；已确认未完成，不自动重跑" }];
            }
            this.saveJob(job);
            if (this.database()) fs.rmSync(this.workingDirectory(job.preparedId), { recursive: true, force: true });
        }
    }
    private tryLoadPacket(preparedId: string, owner: string, id: string) {
        try { return this.loadPacket(preparedId, owner, id); } catch { return undefined; }
    }
    private finishPacket(job: CompilationJob, packet: CompilationOutput) {
        const { status, diagnostics, artifacts } = compilationOutcome(packet, job.scope);
        job.result = { preparedId: job.preparedId, sourceHash: packet.director.sourceHash,
            targets: artifacts.map(({ id, targetId, kind, status, sha256, references }) => ({
                id, targetId, kind, status, sha256, referenceCount: references.length,
            })) };
        job.status = status;
        job.diagnostics = diagnostics;
        job.continuityReceipt = packet.continuityReceipt;
        return status;
    }
    private addContinuityWarnings(id: string, director: DirectorProduction, diagnostics: ProductionDiagnostic[], targetIds?: string[]) {
        if ((director.source.ledger as any)?.contract_version !== 2 || typeof (this.service as any).continuityForDirector !== "function") return undefined;
        const artifacts = director.artifacts.filter(item => item.kind === "h3" && item.status === "ready" && (!targetIds || targetIds.includes(item.targetId)));
        // Missing and stale reports are intentionally silent. Only an existing
        // report covering the same source and runtime can supply warnings.
        const continuity = this.service.continuityForDirector(id, director);
        for (const artifact of artifacts) {
            const blockers = continuityTargetBlockers(continuity, [artifact.targetId]);
            if (!blockers.length) continue;
            artifact.receipt = { ...artifact.receipt, continuityDiagnostics: blockers };
            diagnostics.push(...blockers.map(blocker => ({ code: blocker.code, path: `artifacts.${artifact.targetId}.continuity`, targetId: artifact.targetId,
                message: blocker.message, severity: "warning" as const, blockingActions: [] })));
        }
        return { sourceHash: director.sourceHash, runtimeId: director.engine.runtimeId, reportSourceHash: continuity.report?.sourceHash || null,
            reportRuntimeId: continuity.report?.runtimeId || null, reportOperationId: continuity.report?.operationId || null,
            checkedAt: continuity.report?.checkedAt || null, status: continuity.status };
    }
    private reusableArtifacts(id: string, director: DirectorProduction, targetIds: string[]) {
        const styleAnchor = this.service.canvasStyleAnchorInput(id, director);
        const plan = new Map((Array.isArray(director.source.asset_plan) ? director.source.asset_plan : []).filter(item => item && typeof item === "object")
            .map((item: any) => [String(item.asset_id || item.id || ""), item]));
        return director.artifacts.filter(artifact => targetIds.includes(artifact.targetId) && artifact.status === "ready"
            && artifact.receipt.engineRuntimeId === director.engine.runtimeId && currentCompilationArtifact(director, artifact)
            && crypto.createHash("sha256").update(artifact.prompt, "utf8").digest("hex") === artifact.sha256
            && artifact.receipt.promptHash === artifact.sha256
            && !hasBlockingArtifactDiagnostics(artifact.receipt.diagnostics)
            && (!styleAnchor || artifact.kind !== "image" || String(plan.get(artifact.targetId)?.kind || plan.get(artifact.targetId)?.asset_type || "").toLowerCase() === "style"
                || artifact.references.at(-1)?.nodeId === styleAnchor.nodeId && artifact.references.at(-1)?.role === "style"
                && artifact.references.at(-1)?.storageKey === styleAnchor.storageKey && artifact.references.at(-1)?.sha256 === styleAnchor.sha256));
    }
    private compilationTargets(director: DirectorProduction) {
        const fields = isSubjectPromptAssembly(director.source) ? ["asset_cards", "segments"] : ["asset_plan", "asset_cards", "segments"];
        return [...new Set(fields.flatMap(field => {
            const entries = director.source[field];
            return Array.isArray(entries) ? entries.map(item => String(field === "segments" ? item.id || "" : item.asset_id || item.id || "")).filter(Boolean) : [];
        }))];
    }
    private scheduleJob(job: CompilationJob) {
        const key = this.jobKey(job.owner, job.operationId);
        if (activeJobs.has(key)) return;
        activeJobs.add(key);
        const assertActive = () => {
            if (this.cancelledJobs.has(key)) throw Object.assign(new Error("编译已被较新的目标输入替代"), { code: "COMPILATION_SUPERSEDED" });
        };
        schedule(async () => {
            let aliasSaved = false;
            try {
                assertActive();
                const latestSource = this.service.get(job.id).draft.director;
                if (latestSource) this.assertUnlockedTargets(latestSource, job.scope);
                const directory = this.workingDirectory(job.preparedId);
                if (this.database()) await fs.promises.rm(directory, { recursive: true, force: true });
                assertActive();
                const effective = this.effectiveInput(job.id, job.director, job.scope);
                const { projection, targetIds, reusable, reusedIds, cached, input: rawCompileInput } = effective;
                const boundFiles = this.service.compilationReferenceFiles(job.id, rawCompileInput);
                const digestStarted = performance.now();
                const material = await this.collectMaterial(boundFiles, rawCompileInput, job.referenceDigests);
                job.timingsMs = { ...job.timingsMs, materialDigestMs: performance.now() - digestStarted };
                assertActive();
                const manifestBuildStarted = performance.now();
                const manifest = await this.manifestFingerprint(job.id, job.owner, job.director, job.scope, effective, boundFiles, material, key);
                assertActive();
                const compilerInputFingerprint = manifest.fingerprint;
                job.timingsMs = { ...job.timingsMs, manifestBuildMs: performance.now() - manifestBuildStarted };
                if (job.compilerInputFingerprint && job.compilerInputFingerprint !== compilerInputFingerprint) {
                    job.status = "blocked";
                    job.diagnostics = [...job.diagnostics, { code: "COMPILATION_INPUT_CHANGED", path: "compile.inputManifest", message: "排队编译的素材或输入在恢复前已变化；旧结果未编译，请针对当前输入重新发起编译。", severity: "error" }];
                    return;
                }
                const blocked = this.blockedInput(job.id, job.owner, compilerInputFingerprint);
                if (blocked) {
                    this.saveJob({ operationId: job.operationId, owner: job.owner, id: job.id, expectedRevision: job.expectedRevision,
                        requestHash: job.requestHash, requestFingerprint: job.requestFingerprint, compilerInputFingerprint,
                        reusedFromOperationId: blocked.operationId, createdAt: job.createdAt });
                    aliasSaved = true;
                    return;
                }
                job.references = this.resolveArchivedMaterial(material);
                job.compilerInputFingerprint = compilerInputFingerprint;
                job.scopeHash = projection?.inputHash;
                // Keep the frozen owner source complete; only compiler inputs are scoped.
                job.director = { ...job.director, source: manifest.ownerSource! };
                job.status = "running";
                this.saveJob(job);
                const compileInput = { ...rawCompileInput, source: manifest.inputSource!, sourceHash: manifest.resolvedInputSourceHash! };
                let compiled: ReturnType<Compiler>;
                const workerStarted = performance.now();
                if (cached) compiled = { director: structuredClone(projection?.director || job.director), exitCode: 0,
                    diagnostics: reusable.flatMap(artifact => artifact.receipt.diagnostics || []) as ReturnType<Compiler>["diagnostics"],
                    audit: { status: "REUSED", artifactIds: reusable.map(item => item.id) }, sourceAdjustments: [], acceptance: { reused: true } };
                else if (this.compiler !== compileAchengDirector) compiled = await this.compiler(structuredClone(compileInput), directory, (targetId, label) => job.references[`${targetId}\0${label}`]);
                else compiled = await this.runWorker("compile", { director: compileInput, directory, references: job.references }, key);
                job.timingsMs = { ...job.timingsMs, workerCompileMs: performance.now() - workerStarted };
                assertActive();
                {
                    // Reused targets may be absent from the narrowed compiler output.
                    compiled.director.artifacts = [...compiled.director.artifacts.filter(artifact => !reusedIds.has(artifact.targetId)), ...structuredClone(reusable)];
                    const projectedSourceHash = compiled.director.sourceHash;
                    const outputTargetIds = projection?.targetIds || targetIds;
                    const artifacts = compiled.director.artifacts.filter(artifact => outputTargetIds.includes(artifact.targetId)).map(artifact => {
                        const prior = reusable.find(item => item.kind === artifact.kind && item.targetId === artifact.targetId && item.sha256 === artifact.sha256);
                        if (prior) return prior;
                        const targetScope = { targetIds: [artifact.targetId], output: "selected" as const };
                        const ownerSourceHash = projection || effective.incremental ? job.director.sourceHash : compiled.director.sourceHash;
                        return { ...artifact, sourceHash: ownerSourceHash, receipt: { ...artifact.receipt, sourceHash: ownerSourceHash,
                            engine: artifact.receipt.engine || job.director.engine,
                            ...(artifact.receipt.sourceMap ? { sourceMap: { ...artifact.receipt.sourceMap, sourceHash: ownerSourceHash } } : {}),
                            compilationScope: { scope: targetScope, inputHash: compilationScopeInput(projection || effective.incremental ? job.director : compiled.director, targetScope).inputHash, engine: artifact.receipt.engine || job.director.engine, projectedSourceHash } } };
                    });
                    compiled.director = projection || effective.incremental
                        ? { ...structuredClone(job.director), artifacts: [...job.director.artifacts.filter(item => !outputTargetIds.includes(item.targetId)), ...artifacts] }
                        : { ...compiled.director, artifacts };
                }
                if (compiled.director.workflow.currentWork) compiled.director.workflow.currentWork = { ...compiled.director.workflow.currentWork, inputRevision: job.expectedRevision, sourceHash: compiled.director.sourceHash };
                compiled.diagnostics = [...job.diagnostics, ...compiled.diagnostics];
                applyTargetCompileBlocks(compiled.director, compiled.diagnostics, projection?.targetIds);
                compiled.director = this.stabilizeCompiledDirector(compiled.director);
                const continuityReceipt = this.addContinuityWarnings(job.id, compiled.director, compiled.diagnostics, projection?.targetIds);
                const latest = this.service.get(job.id), latestDirector = latest.draft.director;
                const latestRuntimeDirector = latestDirector ? this.compilationDirector(latestDirector) : undefined;
                const latestDiagnostics: ProductionDiagnostic[] = [];
                const latestInput = latestDirector && this.bindCanvasStyleAnchor(job.id,
                    this.service.resolveSubjectPictureInputs(job.id, this.compilationDirector(job.director), job.scope?.targetIds, true, undefined, latestDiagnostics));
                let latestManifestHash = "";
                const validationStarted = performance.now();
                try { if (latestInput) latestManifestHash = await this.inputManifestFingerprint(job.id, job.owner, latestInput, job.scope, key, true); }
                catch { /* A missing or changed media dependency makes this frozen result stale. */ }
                finally { job.timingsMs = { ...job.timingsMs, postCompileValidationMs: performance.now() - validationStarted }; }
                assertActive();
                const inputsUnchanged = compilationInputsUnchanged({
                    engineRuntimeId: job.director.engine.runtimeId, compilerInputFingerprint: job.compilerInputFingerprint ?? "",
                    baselineHash: job.baselineHash, scope: job.scope, scopeHash: job.scopeHash,
                }, { director: latestDirector, input: latestInput, manifestHash: latestManifestHash, activeRuntimeId: latestRuntimeDirector?.engine.runtimeId });
                if (latestDirector) this.assertUnlockedTargets(latestDirector, job.scope);
                if (!inputsUnchanged) {
                    job.status = "blocked";
                    job.diagnostics = [...job.diagnostics, { code: "COMPILATION_INPUT_CHANGED", path: "compile.inputManifest", message: "编译期间目标输入或引擎版本已变化；旧结果未应用，请对当前目标重新发起编译。", severity: "error" }];
                    return;
                }
                const packet = { owner: job.owner, id: job.id, expectedRevision: job.expectedRevision, baselineHash: job.baselineHash, scope: job.scope, scopeHash: job.scopeHash, inputManifestHash: job.compilerInputFingerprint, targetIds: projection?.targetIds,
                    assetIds: Object.keys(projection?.director.assets || job.director.assets), operationId: `compilation:${job.preparedId}`, resultHash: hash(compiled.director), ...compiled, continuityReceipt };
                if (this.database()) this.saveJob(job, packet);
                else {
                    fs.mkdirSync(directory, { recursive: true });
                    const temporary = this.file(job.preparedId) + ".tmp";
                    fs.writeFileSync(temporary, JSON.stringify({ ...packet, packetHash: hash(packet) }), "utf8"); fs.renameSync(temporary, this.file(job.preparedId));
                }
                const status = this.finishPacket(job, packet);
                // 编译成功后由本作业直接应用，调用方不必再拿 preparedId 调 apply：
                // 少一次往返就少一个被并发写入挤掉 expectedRevision 的窗口。
                if (job.applyOnSuccess && status === "succeeded") {
                    job.applyStatus = "pending";
                    await this.applyAfterCompile(job);
                }
            } catch (error) {
                const superseded = this.cancelledJobs.has(key) || (error as any)?.code === "COMPILATION_SUPERSEDED";
                const errorCode = String((error as any)?.code || "");
                const mediaInputBlock = errorCode.startsWith("COMPILATION_MEDIA_");
                job.status = superseded ? "interrupted" : error instanceof ProductionValidationError || mediaInputBlock ? "blocked" : "failed";
                const diagnostics: ProductionDiagnostic[] = superseded ? [{ code: "COMPILATION_SUPERSEDED", path: "compile", message: "目标输入已更新，旧编译已替代。", severity: "warning" }]
                    : error instanceof ProductionValidationError ? error.diagnostics : [{ code: mediaInputBlock ? errorCode : "COMPILATION_FAILED", path: mediaInputBlock ? "compile.inputManifest" : "compile", message: error instanceof Error ? error.message : String(error), severity: "error" }];
                job.diagnostics = [...job.diagnostics, ...diagnostics];
            } finally {
                this.workers.delete(key);
                if (this.database()) await fs.promises.rm(this.workingDirectory(job.preparedId), { recursive: true, force: true }).catch(() => {});
                try { if (!aliasSaved) this.saveJob(job); }
                finally {
                    activeJobs.delete(key); this.cancelledJobs.delete(key); this.onSettled?.(job.id);
                    console.info("PRODUCTION_COMPILATION_TIMINGS", JSON.stringify({ operationId: job.operationId, timingsMs: job.timingsMs || {} }));
                }
            }
        });
    }

    private file(preparedId: string) {
        if (!/^[a-f0-9-]{36}$/.test(preparedId)) throw new Error("Invalid compilation handle");
        return path.join(this.workingDirectory(preparedId), "packet.json");
    }

    private materialFileEntries(boundFiles: Record<string, string | undefined>, input: DirectorProduction) {
        const entries = new Map<string, string>();
        const collect = (targetId: string, label: string, original?: string) => {
            const file = boundFiles[`${targetId}\0${label}`] || original;
            if (file) entries.set(`${targetId}\0${label}`, file);
        };
        for (const [assetId, asset] of Object.entries(input.assets)) if (asset.storageKey) collect(assetId, "asset");
        for (const field of ["asset_cards", "segments"] as const) for (const card of (input.source[field] || []) as any[]) {
            for (const ref of card.references || []) collect(card.id, ref.label || `<Picture ${ref.image}>`, path.isAbsolute(ref.file || "") ? ref.file : undefined);
            if (field === "segments") for (const binding of card.audio_bindings || []) collect(String(card.id || ""), String(binding.label || ""));
        }
        return entries;
    }
    private captureReferenceDigests(boundFiles: Record<string, string | undefined>, input: DirectorProduction, persistedDirector: DirectorProduction = input) {
        const archivedPathCheck = (this.service as any).isArchivedMediaPath;
        const getDigest = (this.service as any).archivedMediaDigest;
        const referenceDigests: Record<string, string> = {};
        for (const [identity, file] of this.materialFileEntries(boundFiles, input)) {
            if (archivedPathCheck && !archivedPathCheck.call(this.service, file)) throw Object.assign(new Error(`编译引用尚未归档到 Backend MediaStore：${identity}`), { code: "COMPILATION_MEDIA_NOT_ARCHIVED" });
            const digest = getDigest?.call(this.service, file);
            if (archivedPathCheck && !digest) throw Object.assign(new Error(`Backend MediaStore 缺少 SHA-256 索引：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
            if (digest) referenceDigests[identity] = digest;
        }
        const storageKeyForPath = (this.service as any).mediaStorageKeyForPath;
        if (storageKeyForPath) {
            const inspect = (value: any) => {
                if (Array.isArray(value)) return value.forEach(inspect);
                if (!value || typeof value !== "object") return;
                for (const [key, child] of Object.entries(value)) {
                    if (["file", "approved_file"].includes(key) && typeof child === "string" && path.isAbsolute(child)
                        && !storageKeyForPath.call(this.service, child)) {
                        throw Object.assign(new Error(`编译源稿包含未登记的绝对媒体路径：${key}`), { code: "COMPILATION_MEDIA_NOT_ARCHIVED" });
                    }
                    inspect(child);
                }
            };
            inspect(persistedDirector.source);
        }
        return referenceDigests;
    }
    /** Stream each unique file once per verification boundary; never retain media bytes in the Backend process. */
    private async collectMaterial(boundFiles: Record<string, string | undefined>, input: DirectorProduction, expectedDigests?: Record<string, string>) {
        const entries = this.materialFileEntries(boundFiles, input);
        const digests = new Map<string, string>();
        const material = new Map<string, MaterialItem>();
        for (const [identity, file] of entries) {
            const expected = expectedDigests?.[identity];
            const canonicalFile = path.resolve(file);
            let digest = digests.get(canonicalFile);
            if (!digest) {
                try { digest = await sha256FileCached(file); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                        if (expected) throw Object.assign(new Error(`Backend MediaStore 文件在编译提交后丢失：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
                        const archivedPathCheck = (this.service as any).isArchivedMediaPath;
                        if (archivedPathCheck?.call(this.service, file)) throw Object.assign(new Error(`Backend MediaStore 文件缺失：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
                        continue;
                    }
                    throw error;
                }
                digests.set(canonicalFile, digest);
            }
            if (expected && digest !== expected) throw Object.assign(new Error(`Backend MediaStore 文件在编译提交后发生变化：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
            material.set(identity, { digest, file });
        }
        return material;
    }
    private resolveArchivedMaterial(material: Map<string, MaterialItem>) {
        const references: Record<string, string> = {};
        for (const [identity, item] of material) {
            const archivedPathCheck = (this.service as any).isArchivedMediaPath;
            if (archivedPathCheck && !archivedPathCheck.call(this.service, item.file)) throw Object.assign(new Error(`编译引用尚未归档到 Backend MediaStore：${identity}`), { code: "COMPILATION_MEDIA_NOT_ARCHIVED" });
            const indexedDigest = (this.service as any).archivedMediaDigest?.(item.file);
            if (archivedPathCheck && !indexedDigest) throw Object.assign(new Error(`Backend MediaStore 缺少 SHA-256 索引：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
            if (indexedDigest && indexedDigest !== item.digest) throw Object.assign(new Error(`Backend MediaStore 索引摘要与文件内容不一致：${identity}`), { code: "COMPILATION_MEDIA_INTEGRITY_FAILED" });
            references[identity] = item.file;
        }
        return references;
    }

    async prepare(id: string, owner: string, expectedRevision: number, candidate?: DirectorProduction) {
        // Internal compatibility helper for direct service callers. Public compile
        // submissions use a caller-owned operationId and return the queued receipt.
        const current = this.service.get(id);
        if (expectedRevision > current.revision) throw new ProductionConflictError(current);
        if (!current.draft.director) throw new Error("缺少正式导演源稿");
        const preflightDirector = this.compilationDirector(candidate || current.draft.director);
        const preflight = await this.service.preflight(id, { action: "compile", request: { expectedRevision: current.revision, director: preflightDirector } });
        const globalBlockers = preflight.diagnostics.filter(isGlobalCompilationBlocker);
        if (globalBlockers.length) throw new ProductionValidationError(globalBlockers);
        const operationId = `internal-prepare:${crypto.randomUUID()}`;
        this.enqueue(id, owner, operationId, expectedRevision, candidate);
        let status = this.getCompilation(id, owner, operationId);
        while (["queued", "running"].includes(status.status)) {
            await new Promise<void>(resolve => setImmediate(resolve));
            status = this.getCompilation(id, owner, operationId);
        }
        const job = this.loadJob(operationId, owner);
        if (!job) throw new Error("编译回执不存在或不属于当前制作对象");
        if (job.status !== "succeeded" || !job.preparedId) {
            if (job.diagnostics.some(item => item.code === "COMPILATION_INPUT_CHANGED")) throw new ProductionConflictError(this.service.get(id));
            if (job.status === "blocked") throw new ProductionValidationError(job.diagnostics);
            throw new Error(job.diagnostics[0]?.message || `编译 ${job.status}`);
        }
        const packet = this.loadPacket(job.preparedId, owner, id);
        return { preparedId: job.preparedId, operationId: packet.operationId, expectedRevision: job.expectedRevision,
            sourceHash: packet.director.sourceHash, engine: packet.director.engine, continuityReceipt: packet.continuityReceipt,
            diagnostics: packet.diagnostics, audit: packet.audit, sourceAdjustments: packet.sourceAdjustments,
            targets: packet.director.artifacts.map((artifact: any) => ({ id: artifact.id, targetId: artifact.targetId, kind: artifact.kind,
                status: artifact.status, sha256: artifact.sha256, references: artifact.references, diagnostics: artifact.receipt.diagnostics })),
            mediaSubmitted: false };
    }

    /**
     * 编译成功后的自动应用。失败只改 applyStatus，不回退 status：
     * 编译成功是既成事实，把 status 改掉会让画布上已成立的可应用结论消失。
     */
    private async applyAfterCompile(job: CompilationJob) {
        try {
            // 至少一个目标 ready 才应用；不能用首条代表全部（部分成功是合法状态）。
            // 直接读内存 job：此刻 DB 里的回执还没带 result，绕一圈 getCompilation 会读到空 targets。
            const items = (job.result?.targets || []) as Array<{ targetId?: string; status?: string }>;
            if (!items.some(item => item.status === "ready")) {
                job.applyStatus = "failed";
                job.application = { status: "failed", code: "CLIP_COMPILATION_NOT_READY",
                    targetId: items[0]?.targetId, message: "编译成功但没有可应用的 ready 目标；按该目标诊断补齐后重新编译。" };
                return;
            }
            job.application = await this.apply(job.id, job.owner, job.preparedId);
            job.applyStatus = "applied";
        } catch (error) {
            job.applyStatus = "failed";
            job.application = { status: "failed",
                code: String((error as any)?.code || "COMPILATION_APPLY_FAILED"),
                message: error instanceof Error ? error.message : String(error),
                ...(Array.isArray((error as any)?.diagnostics) ? { diagnostics: (error as any).diagnostics } : {}) };
        }
    }

    async apply(id: string, owner: string, preparedId: string) {
        const savedJob = this.packetJob(preparedId);
        if (savedJob?.application) {
            if (savedJob.owner !== owner || savedJob.id !== id) throw new Error("Compilation belongs to a different production");
            return { ...savedJob.application, replayed: true };
        }
        const packet = this.loadPacket(preparedId, owner, id);
        const current = this.service.get(id);
        const committed = this.service.operationReceipt?.(id, packet.operationId);
        if (committed) {
            const receipt = { revision: committed.revision, sourceHash: committed.draft.director?.sourceHash, referenceSync: committed.referenceSync, replayed: true, mediaSubmitted: false };
            this.markApplied(this.packetJob(preparedId), receipt);
            return receipt;
        }
        const outcome = compilationOutcome(packet, savedJob?.scope);
        if (outcome.unusable) throw new ProductionValidationError([outcome.unusable]);
        if (outcome.status === "blocked") throw new Error("Compilation has unresolved global errors; correct its source and prepare a new packet");
        const overwriteCompiledPromptTargets = new Set(outcome.artifacts.filter(item => item.status === "ready").map(item => item.targetId));
        this.assertUnlockedTargets(current.draft.director || packet.director, packet.scope);
        // 果实无关的产物抖动不该作废一次已完成的编译：artifacts 是派生物，
        // 而 compile→apply 之间后台刷新几乎必然改写它。比较一律先剥掉 artifacts。
        const derivedStable = (director: any) => hash({ ...director, artifacts: [] });
        if (packet.inputManifestHash && current.draft.director) {
            const validationStarted = performance.now();
            const workerKey = this.jobKey(owner, packet.operationId);
            const diagnostics: ProductionDiagnostic[] = [];
            const currentInput = this.bindCanvasStyleAnchor(id, this.service.resolveSubjectPictureInputs(id,
                this.compilationDirector(current.draft.director), packet.scope?.targetIds, true, undefined, diagnostics));
            activeApplyValidations++;
            try {
                const manifestMatches = await this.inputManifestFingerprint(id, owner, currentInput, packet.scope, workerKey) === packet.inputManifestHash;
                if (!manifestMatches
                    && derivedStable(this.compilationDirector(current.draft.director)) !== derivedStable(this.compilationDirector(packet.director))) throw new ProductionConflictError(current);
            } finally {
                activeApplyValidations--;
                console.info("PRODUCTION_COMPILATION_TIMINGS", JSON.stringify({ operationId: packet.operationId, timingsMs: { applyValidationMs: performance.now() - validationStarted } }));
            }
        }
        // apply 与 commit 之间只要有一次后台派生写入（刷新/发布），revision 就会前进；
        // 这不是源稿冲突，重读最新 revision 再提交即可。真冲突（scope 输入变了）仍抛错。
        const applyWithRebase = async (buildMerged: (fresh: any) => any) => {
            let lastError: unknown;
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const fresh = this.service.get(id);
                if (!fresh.draft.director) throw new ProductionConflictError(fresh);
                const merged = buildMerged(fresh);
                this.service.verifyCompilationBindings(id, merged, { allowUnreferencedAssetNodes: true });
                try {
                    return await this.service.edit(id, { operationId: packet.operationId, expectedRevision: fresh.revision, ops: [{ type: "set_director_production", director: merged }] }, undefined, false, undefined, undefined, overwriteCompiledPromptTargets);
                } catch (error) {
                    if (!(error instanceof ProductionConflictError) || attempt === 2) throw error;
                    lastError = error;
                }
            }
            throw lastError;
        };
        if (packet.scope) {
            const targets = new Set<string>(packet.targetIds);
            const result = await applyWithRebase(fresh => {
                const applyDiagnostics: ProductionDiagnostic[] = [];
                const latest = this.service.resolveSubjectPictureInputs(id, { ...fresh.draft.director, engine: packet.director.engine }, packet.scope?.targetIds, true, undefined, applyDiagnostics);
                const input = compilationScopeInput(latest, packet.scope);
                if (input.inputHash !== packet.scopeHash && input.legacyInputHash !== packet.scopeHash) throw new ProductionConflictError(fresh);
                const preserved = structuredClone(latest); preserveCompilationProvenance(preserved);
                for (const assetId of packet.assetIds || []) if (packet.director.assets[assetId]) preserved.assets[assetId] = structuredClone(packet.director.assets[assetId]);
                return { ...preserved, engine: packet.director.engine, artifacts: [...preserved.artifacts.filter(item => !targets.has(item.targetId)), ...packet.director.artifacts.filter((item: any) => targets.has(item.targetId))] };
            });
            const receipt = { referenceSync: result.referenceSync, revision: result.revision, sourceHash: result.draft.director?.sourceHash, replayed: result.replayed === true, operationId: packet.operationId, mediaSubmitted: false };
            this.markApplied(this.packetJob(preparedId), receipt);
            return receipt;
        }

        const currentDirector = current.draft.director;
        if (!currentDirector || derivedStable(currentDirector) !== derivedStable(packet.director)) throw new ProductionConflictError(current);
        this.service.verifyCompilationBindings(id, packet.director, { allowUnreferencedAssetNodes: true });
        const result = await this.service.edit(id, { operationId: packet.operationId, expectedRevision: packet.expectedRevision, ops: [{ type: "set_director_production", director: packet.director }] }, undefined, false, undefined, undefined, overwriteCompiledPromptTargets);
        const receipt = { referenceSync: result.referenceSync, revision: result.revision, replayed: result.replayed === true, publishedVersion: result.publishedVersion, sourceHash: result.draft.director?.sourceHash, operationId: packet.operationId, mediaSubmitted: false };
        this.markApplied(this.packetJob(preparedId), receipt);
        return receipt;
    }
}

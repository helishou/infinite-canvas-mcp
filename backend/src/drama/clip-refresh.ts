import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { compilationScopeInput, currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { EpisodeProductionService } from "./production.js";
import type { EpisodeProductionRunner } from "./production-runner.js";

type Status = "queued" | "checking" | "compiling" | "applying" | "succeeded" | "blocked" | "failed" | "superseded" | "interrupted";
export type ClipRefreshJob = {
    owner: { kind: string; id: string }; operationId: string; parentOperationId: string; compilationOperationId: string; continuityOperationId: string;
    segmentId: string; savedRevision: number; sourceHash: string; inputHash: string; status: Status;
    snapshot: DirectorProduction; affectedTargets: string[]; diagnostics: any[]; timings: Record<string, number>;
    createdAt: string; updatedAt: string; preparedId?: string; application?: any; compileRevision?: number; continuityRevision?: number;
    /** 重排计数与下次尝试时间：异步校验期间被其它编辑打断时按退避重排，而不是直接 failed。 */
    attempts?: number; nextAttemptAt?: string; retryReason?: string;
};
const activeStatuses = ["queued", "checking", "compiling", "applying"];
/** 多会话同时编辑同一份制作稿时，异步校验窗口内被改写属于常态；这类失败重排就能过，不该落成终态。 */
const MAX_REFRESH_ATTEMPTS = 3;const REFRESH_BACKOFF_MS = [400, 1200, 2500];
const RETRYABLE_REFRESH_CODES = new Set(["SOURCE_CHANGED_DURING_VALIDATION", "PRODUCTION_CONFLICT", "COMPILATION_INPUT_CHANGED", "REVISION_CONFLICT"]);
/** 判断一次刷新失败是否只是「别人在我校验期间改了稿」，属于可重排的瞬时冲突。 */
export function retryableRefreshFailure(error: unknown) {
    const code = String((error as any)?.code || "");
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (RETRYABLE_REFRESH_CODES.has(code)) return true;
    if (/^\s*(SOURCE_CHANGED_DURING_VALIDATION|PRODUCTION_CONFLICT|REVISION_CONFLICT)/i.test(message)) return true;
    if (error instanceof Error && "current" in error && error.message.includes("制作稿版本已变化")) return true;
    return /SOURCE_CHANGED_DURING_VALIDATION/i.test(message);
}
/** Terminal jobs never resume, so their embedded DirectorProduction snapshot is dead weight (multi-MB rows made currentBySegment scan seconds). */
const prunedOwners = new Set<string>();
export const clipRefreshScope = (segmentId: string) => ({ targetIds: [segmentId], output: "selected" as const });
export class ClipRefreshStore {
    constructor(private db: DatabaseSync, readonly owner: { kind: string; id: string }) {}
    register(parentOperationId: string, savedRevision: number, before: DirectorProduction, snapshot: DirectorProduction, segmentId: string) {
        const operationId = `${parentOperationId}:clip:${segmentId}`;
        const suffix = crypto.createHash("sha256").update(JSON.stringify({ owner: this.owner, operationId })).digest("hex");
        const job: ClipRefreshJob = { owner: this.owner, operationId, parentOperationId, compilationOperationId: `clip-refresh:${suffix}`, continuityOperationId: `clip-continuity:${suffix}`,
            segmentId, savedRevision, sourceHash: snapshot.sourceHash, inputHash: compilationScopeInput(snapshot, clipRefreshScope(segmentId)).inputHash,
            snapshot, affectedTargets: before.artifacts.filter(a => a.kind === "h3" && currentCompilationArtifact(before, a) && !currentCompilationArtifact(snapshot, a)).map(a => a.targetId),
            status: "queued", diagnostics: [], timings: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        this.db.prepare("INSERT INTO production_clip_refresh_jobs(owner_kind, owner_id, operation_id, parent_operation_id, compilation_id, status, job_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(this.owner.kind, this.owner.id, operationId, parentOperationId, job.compilationOperationId, job.status, JSON.stringify(job));
        return job;
    }
    get(compilationId: string): ClipRefreshJob | undefined {
        const row = this.db.prepare("SELECT job_json FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=? AND (compilation_id=? OR operation_id=?)").get(this.owner.kind, this.owner.id, compilationId, compilationId);
        return row ? JSON.parse(String(row.job_json)) : undefined;
    }
    byEdit(operationId: string): ClipRefreshJob | undefined {
        const row = this.db.prepare("SELECT job_json FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=? AND parent_operation_id=? ORDER BY operation_id LIMIT 1").get(this.owner.kind, this.owner.id, operationId);
        return row ? JSON.parse(String(row.job_json)) : undefined;
    }
    byEditAll(operationId: string): ClipRefreshJob[] {
        return this.db.prepare("SELECT job_json FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=? AND parent_operation_id=? ORDER BY operation_id").all(this.owner.kind, this.owner.id, operationId).map(r => JSON.parse(String(r.job_json)));
    }
    bySegment(segmentId: string): ClipRefreshJob[] {
        return this.db.prepare("SELECT job_json FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=? AND json_extract(job_json,'$.segmentId')=? ORDER BY json_extract(job_json,'$.savedRevision') DESC, json_extract(job_json,'$.updatedAt') DESC")
            .all(this.owner.kind, this.owner.id, segmentId).map(r => JSON.parse(String(r.job_json)));
    }
    pending(): ClipRefreshJob[] {
        return this.db.prepare("SELECT job_json FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=? AND status IN ('queued','checking','compiling','applying')").all(this.owner.kind, this.owner.id).map(r => JSON.parse(String(r.job_json)));
    }
    currentBySegment(): ClipRefreshJob[] {
        const ownerKey = `${this.owner.kind}:${this.owner.id}`;
        if (!prunedOwners.has(ownerKey)) {
            this.db.prepare("UPDATE production_clip_refresh_jobs SET job_json=json_remove(job_json,'$.snapshot') WHERE owner_kind=? AND owner_id=? AND status NOT IN ('queued','checking','compiling','applying') AND json_extract(job_json,'$.snapshot') IS NOT NULL")
                .run(this.owner.kind, this.owner.id);
            prunedOwners.add(ownerKey);
        }
        const query = "SELECT job_json FROM (SELECT job_json, ROW_NUMBER() OVER(PARTITION BY json_extract(job_json,'$.segmentId') ORDER BY json_extract(job_json,'$.updatedAt') DESC, operation_id DESC) AS rank FROM production_clip_refresh_jobs WHERE owner_kind=? AND owner_id=?) WHERE rank=1";
        return this.db.prepare(query).all(this.owner.kind, this.owner.id).map(row => JSON.parse(String(row.job_json)));
    }
    owners(): string[] {
        return this.db.prepare("SELECT DISTINCT owner_id FROM production_clip_refresh_jobs WHERE owner_kind=? AND status IN ('queued','checking','compiling','applying')").all(this.owner.kind).map(r => String(r.owner_id));
    }
    save(job: ClipRefreshJob) {
        job.updatedAt = new Date().toISOString();
        const payload = activeStatuses.includes(job.status) ? job : { ...job, snapshot: undefined };
        this.db.prepare("UPDATE production_clip_refresh_jobs SET status=?, job_json=? WHERE owner_kind=? AND owner_id=? AND compilation_id=?")
            .run(job.status, JSON.stringify(payload), this.owner.kind, this.owner.id, job.compilationOperationId);
    }
}

export function clipRefreshReceipt(job: ClipRefreshJob) {
    return { sourceSaved: true, operationId: job.operationId, status: job.status, segmentId: job.segmentId, savedRevision: job.savedRevision,
        sourceHash: job.sourceHash, compilationOperationId: job.compilationOperationId, selectedTargets: [job.segmentId],
        createdAt: job.createdAt, updatedAt: job.updatedAt,
        affectedTargets: job.affectedTargets, affectedReason: "Registered target inputs changed", blockingDiagnostic: job.diagnostics[0],
        timings: job.timings,
        ...(job.attempts ? { attempts: job.attempts, retryReason: job.retryReason, nextAttemptAt: job.nextAttemptAt } : {}),
        ...(job.application ? { application: { revision: job.application.revision, sourceHash: job.application.sourceHash,
            referenceSync: (job.application.referenceSync || []).map((item: any) => ({ targetId: item.targetId, status: item.status,
                referenceCount: item.referenceCount, ...(item.diagnostics?.length ? { diagnostics: item.diagnostics } : {}) })) } } : {}), mediaSubmitted: false };
}

/** Refreshes only synchronize the authoritative canvas inputs; they do not author text. */
export class ClipRefreshCoordinator {
    private active = new Set<string>();
    private wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    constructor(private service: EpisodeProductionService, private runner: Pick<EpisodeProductionRunner, "prepareTargets"> | undefined, private owner: string) {}
    recover() { for (const id of this.service.clipRefreshStore("").owners()) this.wake(id); }
    wake(id: string) {
        let store: ClipRefreshStore;
        try { store = this.service.clipRefreshStore(id); } catch { return; }
        const pending = store.pending();
        const latestBySegment = new Map<string, ClipRefreshJob>();
        for (const job of pending) {
            const latest = latestBySegment.get(job.segmentId);
            if (!latest || job.savedRevision > latest.savedRevision || job.savedRevision === latest.savedRevision && job.createdAt > latest.createdAt) latestBySegment.set(job.segmentId, job);
        }
        for (const job of pending) {
            if (latestBySegment.get(job.segmentId) === job) continue;
            job.status = "superseded";
            job.diagnostics = [...job.diagnostics, { code: "CLIP_REFRESH_SUPERSEDED", targetId: job.segmentId, message: "同一 Clip 已保存更新版本，旧刷新已替代。" }];
            store.save(job);
        }
        for (const job of latestBySegment.values()) {
            // 退避等待期内不推进，到点再自己唤醒；否则每次 compilation 结束都会白跑一轮。
            const due = job.nextAttemptAt ? Date.parse(job.nextAttemptAt) : 0;
            if (due > Date.now()) { this.scheduleWake(id, job, due - Date.now()); continue; }
            void this.advance(id, job, store);
        }
    }
    private scheduleWake(id: string, job: ClipRefreshJob, delayMs: number) {
        const key = `${id}:${job.operationId}`;
        if (this.wakeTimers.has(key)) return;
        const timer = setTimeout(() => {
            this.wakeTimers.delete(key);
            let store: ClipRefreshStore;
            try { store = this.service.clipRefreshStore(id); } catch { return; }
            const current = store.get(job.operationId);
            if (!current || !activeStatuses.includes(current.status)) return;
            void this.advance(id, current, store);
        }, Math.max(0, delayMs));
        timer.unref?.();
        this.wakeTimers.set(key, timer);
    }
    // Keep the public refresh ID while giving a conflicted preparation a fresh attempt.
    private retryLater(id: string, job: ClipRefreshJob, store: ClipRefreshStore, reason: string): boolean {
        const attempts = (job.attempts || 0) + 1;
        if (attempts > MAX_REFRESH_ATTEMPTS) return false;
        job.attempts = attempts;
        job.retryReason = reason;
        job.nextAttemptAt = new Date(Date.now() + REFRESH_BACKOFF_MS[Math.min(attempts, REFRESH_BACKOFF_MS.length) - 1]).toISOString();
        job.application = undefined;
        job.diagnostics = [{ code: "CLIP_REFRESH_RETRY_SCHEDULED", targetId: job.segmentId, severity: "warning",
            message: `刷新在异步校验期间与其它编辑冲突（${reason}），已按退避重排第 ${attempts}/${MAX_REFRESH_ATTEMPTS} 次；同一 operationId 继续查询即可` }];
        job.status = "queued";
        store.save(job);
        this.scheduleWake(id, job, Date.parse(job.nextAttemptAt) - Date.now());
        return true;
    }
    wakeSourceCanvas(projectId: string, nodeIds: string[], revision: number, eventId: string) {
        const consumers = this.service.subjectClipConsumers(projectId, nodeIds);
        for (const consumer of consumers) {
            let record: any;
            try { record = this.service.get(consumer.owner_id); } catch { continue; }
            const director = record.draft.director as DirectorProduction | undefined;
            if (!director || !clipRefreshScope(consumer.segment_id).targetIds.every(target => (director.source.segments as any[] || []).some(segment => segment.id === target))) continue;
            let resolved: DirectorProduction;
            try { resolved = this.service.resolveSubjectPictureInputs(consumer.owner_id, director, [consumer.segment_id], true, undefined, []); }
            catch (error) {
                const store = this.service.clipRefreshStore(consumer.owner_id);
                const parent = `smart-result:${projectId}:${revision}:${eventId}`;
                const prior = store.byEditAll(parent).some(job => job.segmentId === consumer.segment_id);
                if (!prior) store.register(parent, record.revision, director, director, consumer.segment_id);
                this.wake(consumer.owner_id);
                continue;
            }
            const priorInput = compilationScopeInput(director, clipRefreshScope(consumer.segment_id)).inputHash;
            const nextInput = compilationScopeInput(resolved, clipRefreshScope(consumer.segment_id)).inputHash;
            if (priorInput === nextInput) continue;
            const store = this.service.clipRefreshStore(consumer.owner_id), parent = `smart-result:${projectId}:${revision}:${eventId}`;
            if (!store.byEditAll(parent).some(job => job.segmentId === consumer.segment_id)) store.register(parent, record.revision, director, resolved, consumer.segment_id);
            this.wake(consumer.owner_id);
        }
    }
    inspect(id: string, operationId: string, view: "status" | "targets" | "diagnostics" = "status", offset = 0, pageSize?: number) {
        const store = this.service.clipRefreshStore(id);
        const exact = store.get(operationId);
        const jobs = exact ? [exact] : store.byEditAll(operationId);
        if (!jobs.length) return undefined;
        const targetReceipt = (job: ClipRefreshJob) => {
            const receipt = clipRefreshReceipt(job);
            const referenceSync = job.application?.referenceSync?.filter((sync: any) => sync.targetId === job.segmentId) || [];
            return { ...receipt, referenceSync, ...(receipt.application ? { application: { ...receipt.application, referenceSync } } : {}) };
        };
        if (jobs.length > 1) {
            const targets = jobs.map(targetReceipt);
            const statuses = targets.map(item => String(item.status));
            const status = statuses.every(item => item === "succeeded") ? "succeeded"
                : statuses.some(item => activeStatuses.includes(item as Status)) ? "running"
                : statuses.some(item => item === "blocked") ? "blocked"
                : statuses.some(item => item === "failed") ? "failed"
                : statuses.some(item => item === "interrupted") ? "interrupted" : "superseded";
            const detailed = targets.map(item => ({ segmentId: item.segmentId, status: item.status, compilationOperationId: item.compilationOperationId,
                referenceSync: item.referenceSync,
                ...(item.blockingDiagnostic ? { blockingDiagnostic: item.blockingDiagnostic } : {}) }));
            // 状态轮询只需要段级状态；编译回执/参考同步明细走 view=targets，避免多目标时每次轮询回传几十 KB。
            const listed = view === "status"
                ? detailed.map(item => ({ segmentId: item.segmentId, status: item.status,
                    ...(item.blockingDiagnostic ? { blockingDiagnostic: item.blockingDiagnostic } : {}) }))
                : detailed;
            const summary = { sourceSaved: true, operationId, status, targetCount: targets.length, targetIds: targets.map(item => item.segmentId),
                counts: { ready: statuses.filter(item => item === "succeeded").length, running: statuses.filter(item => activeStatuses.includes(item as Status)).length,
                    blocked: statuses.filter(item => item === "blocked").length, failed: statuses.filter(item => item === "failed").length },
                phases: { source: "saved", refresh: status,
                application: targets.every(item => item.referenceSync.some((sync: any) => sync.status === "ready")) ? "ready" : "pending",
                    mediaSubmitted: false },
                mediaSubmitted: false, targets: listed,
                nextAction: status === "running" ? { action: "wait", tool: "production_get_clip_refresh", input: { id, kind: this.owner.startsWith("/canvas/") ? "canvas" : this.owner.startsWith("/drama/scenes/") ? "scene" : "episode", operationId } }
                    : status === "succeeded" ? { action: "done" } : { action: "review_targets", message: "先处理阻塞目标的诊断；已就绪目标无需重复刷新。" } };
            if (view === "status") return summary;
            if (!pageSize) throw new Error("查询刷新列表必须指定 pageSize");
            const items = view === "diagnostics" ? targets.flatMap(item => item.blockingDiagnostic ? [{ targetId: item.segmentId, ...item.blockingDiagnostic }] : []) : summary.targets;
            return { ...summary, items: items.slice(offset, offset + pageSize), total: items.length, nextOffset: offset + pageSize < items.length ? offset + pageSize : null };
        }
        const job = jobs[0];
        const target = targetReceipt(job);
        const targetSync = job.application?.referenceSync?.find((sync: any) => sync.targetId === job.segmentId);
        const base = { ...target, operationId,
            phases: { source: "saved", refresh: job.status,
                application: targetSync?.status === "ready" ? "ready" : job.application ? "blocked" : "pending",
                mediaSubmitted: false },
            nextAction: { action: activeStatuses.includes(job.status) ? "wait" : job.status === "succeeded" ? "done" : "review_diagnostic", message: activeStatuses.includes(job.status) ? "沿原 operationId 查询" : "按目标诊断处理；不自动重新提交" } };
        if (view === "status") return base;
        if (!pageSize) throw new Error("查询刷新列表必须指定 pageSize");
        const items = view === "diagnostics" ? job.diagnostics : [{ targetId: job.segmentId, status: job.status }];
        return { ...base, items: items.slice(offset, offset + pageSize), total: items.length, nextOffset: offset + pageSize < items.length ? offset + pageSize : null };
    }
    private async advance(id: string, job: ClipRefreshJob, store: ClipRefreshStore) {
        const key = job.compilationOperationId;
        if (this.active.has(key)) return;
        this.active.add(key);
        // 走到这里说明退避等待已到期（或首次执行），下一次冲突要重新计时。
        job.nextAttemptAt = undefined;
        const step = (status: Status) => { job.status = status; store.save(job); };
        try {
            if (!this.runner) throw new Error("画布同步服务不可用");
            const preparationId = `clip-input-sync:${job.compilationOperationId}${job.attempts ? `:r${job.attempts}` : ""}`;
            const replay = this.service.clipRefreshPreparationReceipt?.(id, preparationId);
            if (replay) {
                job.application = { revision: replay.revision, sourceHash: replay.draft.director?.sourceHash, referenceSync: replay.referenceSync };
                step(this.syncStatus(job)); return;
            }
            const current = this.service.get(id), stored = current.draft.director;
            if (!stored) { step("superseded"); return; }
            const d = this.service.resolveSubjectPictureInputs(id, stored, [job.segmentId], true, undefined, []);
            if (compilationScopeInput(d, clipRefreshScope(job.segmentId)).inputHash !== job.inputHash) { step("superseded"); return; }
            const occupied = this.service.targetOccupancy(id, [job.segmentId]);
            if (occupied.length) { job.diagnostics = occupied.map(o => ({ code: "TARGET_OCCUPIED", targetId: job.segmentId, message: o.nextAction.message, nextAction: o.nextAction })); step("blocked"); return; }
            job.diagnostics = [];
            step("applying");
            const applied = await this.runner.prepareTargets(id, current.revision, [`segment:${job.segmentId}`], preparationId, undefined, { directClipSync: true });
            job.application = { revision: applied.revision, sourceHash: applied.draft.director?.sourceHash, referenceSync: applied.referenceSync };
            job.status = this.syncStatus(job);
            job.timings.totalMs = Date.now() - Date.parse(job.createdAt); store.save(job);
        } catch (error) {
            const code = String((error as any)?.code || "CLIP_REFRESH_FAILED");
            job.diagnostics = (error as any)?.diagnostics || [{ code, targetId: job.segmentId, message: error instanceof Error ? error.message : String(error) }];
            const blockedByValidation = Boolean((error as any)?.diagnostics);
            // 只有「别的编辑在异步校验窗口里改了稿」才重排；真正的校验错误必须留给用户处理。
            if (!blockedByValidation && retryableRefreshFailure(error) && this.retryLater(id, job, store, String((error as Error)?.message || code).slice(0, 120))) return;
            step(blockedByValidation ? "blocked" : "failed");
        } finally { this.active.delete(key); }
    }
    private syncStatus(job: ClipRefreshJob): Status {
        const sync = job.application?.referenceSync?.find((r: any) => r.targetId === job.segmentId);
        if (!sync || sync.status !== "ready") {
            job.diagnostics = sync?.diagnostics?.length ? sync.diagnostics : [{ code: "CLIP_REFERENCE_SYNC_REQUIRED", targetId: job.segmentId, message: "画布参考尚未就绪" }];
            return "blocked";
        }
        return "succeeded";
    }
}

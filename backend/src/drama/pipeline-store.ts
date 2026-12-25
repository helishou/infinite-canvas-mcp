/**
 * 全自动流水线持久化（对齐影策 drama_jobs / drama_productions 状态记录）。
 *
 * 独立 DatabaseSync 连接指向同一个 runtime.sqlite（WAL 模式允许多连接，本仓本来就是多连接
 * 架构）。这样无需把方法塞进 BackendDatabase 大类、也不用升 schema version——表由
 * DRAMA_PIPELINE_DDL 在 BackendDatabase 构造时补建。
 */
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE } from "../config.js";
import { storedJsonText } from "../json-storage.js";
import { VIDEO_RECEIPT_ARCHIVED } from "../canvas/video-submission-recovery.js";
import { dispatchScope } from "./pipeline/dispatch-scope.js";
import { readVideoSubmission } from "./pipeline/video-submission.js";
import { latestClipVideoReceiptId } from "./clip-generation-receipt.js";

/** 存储 JSON（TEXT 或 Brotli BLOB）→ 值；坏行回退 fallback，不抛。 */
function parseStoredJson(value: unknown, fallback: unknown): unknown {
    try {
        const text = value instanceof Uint8Array || typeof value === "string" ? storedJsonText(value) : JSON.stringify(value ?? "");
        const parsed: unknown = JSON.parse(text);
        return parsed ?? fallback;
    } catch { return fallback; }
}

/** references/outputs 瘦身投影：只留展示/预览必要字段，丢弃文件内容等大字段。 */
function slimMediaRefs(value: unknown): Array<Record<string, unknown>> {
    const parsed = parseStoredJson(value, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
        .map((item) => {
            const picked: Record<string, unknown> = {};
            for (const key of ["id", "bindingId", "assetId", "label", "role", "name", "filename", "type", "mediaType", "mimeType", "storageKey", "url", "subjectId", "ordinal", "token", "enabled"]) {
                if (item[key] !== undefined && item[key] !== null && String(item[key]).trim() !== "") picked[key] = item[key];
            }
            return picked;
        });
}

export type PipelineStatus = "running" | "paused" | "completed";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export type PipelineRow = {
    drama_id: string;
    status: PipelineStatus;
    review_mode: string;
    media_mode: string;
    pause_reason: string | null;
    last_tick_at: string | null;
    revision: number;
    created_at: string;
    updated_at: string;
};

export type JobRow = {
    id: string;
    drama_id: string;
    episode_id: string | null;
    kind: string;
    stage: string;
    status: JobStatus;
    priority: number;
    attempt: number;
    dedupe_key: string;
    task_id: string | null;
    label: string;
    payload_json: string;
    attempts_json: string;
    error: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
    updated_at: string;
};

/** 占池运行作业明细（跨剧目）：池等待文案的占用者归属来源。 */
export type PoolOccupant = {
    kind: string;
    dramaId: string;
    dramaName: string;
    label: string;
    episodeNumber: number | null;
    startedAt: string | null;
};

const parseJson = (value: unknown, fallback: unknown) => {
    try {
        const parsed = typeof value === "string" ? JSON.parse(value) : value;
        return parsed ?? fallback;
    } catch { return fallback; }
};

// 一个快照仅对应一次执行或一次直写接管；不能仅比较精度为毫秒的时间戳。
const snapshotWhere = "drama_id=? AND episode_id IS ? AND kind=? AND stage=? AND attempt=? AND task_id IS ? AND updated_at=? AND payload_json=?";
const snapshotValues = (job: JobRow) => [job.drama_id, job.episode_id, job.kind, job.stage, job.attempt,
    job.task_id, job.updated_at, job.payload_json];

// A retry resets attempt, so a later failure can have the very same attempt and timestamp.
// Project and compare the same evidence, including the attempt history and frozen input.
const retryWhere = `id=? AND status=? AND ${snapshotWhere} AND created_at=? AND attempts_json=? AND error IS ? AND dedupe_key=? AND finished_at IS ?`;
const retryValues = (job: JobRow) => [job.id, job.status, ...snapshotValues(job), job.created_at,
    job.attempts_json, job.error, job.dedupe_key, job.finished_at];

export function retryVersion(job: JobRow, target = job) {
    return createHash("sha256").update(JSON.stringify([retryValues(job), target === job ? null : retryValues(target)])).digest("hex");
}

// A committed job may be waiting to observe an original task that is absent
// from the local task ledger. Its receipt stays intact; it is not in-flight work.
const occupiesSql = `COALESCE(json_extract(payload_json, '$.receiptMissingForTaskId') = task_id, 0) = 0
    AND COALESCE(json_extract(payload_json, '$.submissionReviewForTaskId') = task_id, 0) = 0`;
const activeTaskStatuses = "('queued','running')";
const accountOccupancySql = `(
    (SELECT COUNT(*) FROM tasks WHERE status IN ${activeTaskStatuses}) +
    (SELECT COUNT(*) FROM drama_pipeline_jobs AS active_job
        WHERE active_job.status='running' AND ${occupiesSql}
        AND NOT EXISTS (SELECT 1 FROM tasks
            WHERE tasks.id = active_job.task_id AND tasks.status IN ${activeTaskStatuses}))
)`;

export const PIPELINE_LEASE_TTL_MS = 2 * 60_000;

export class PipelineStore {
    private db: DatabaseSync;

    constructor(file: string = DB_FILE) {
        this.db = new DatabaseSync(file);
        this.db.function("stored_json_text", { deterministic: true }, storedJsonText);
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    }

    close() { this.db.close(); }

    // ── pipelines ────────────────────────────────────────────────────────
    get(dramaId: string): PipelineRow | undefined {
        return this.db.prepare("SELECT * FROM drama_pipelines WHERE drama_id=?").get(dramaId) as PipelineRow | undefined;
    }

    /** 创建或更新流水线意图；已存在时只在显式传值处更新，revision CAS 递增。 */
    upsert(input: { dramaId: string; status?: PipelineStatus; reviewMode?: string; mediaMode?: string; pauseReason?: string | null }): PipelineRow {
        const now = new Date().toISOString();
        const existing = this.get(input.dramaId);
        if (!existing) {
            this.db.prepare("INSERT INTO drama_pipelines(drama_id,status,review_mode,media_mode,pause_reason,revision,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?)")
                .run(input.dramaId, input.status ?? "running", input.reviewMode ?? "auto", input.mediaMode ?? "auto", input.pauseReason ?? null, now, now);
        } else {
            this.db.prepare("UPDATE drama_pipelines SET status=?, review_mode=?, media_mode=?, pause_reason=?, revision=revision+1, updated_at=? WHERE drama_id=?")
                .run(input.status ?? existing.status, input.reviewMode ?? existing.review_mode, input.mediaMode ?? existing.media_mode,
                    input.pauseReason !== undefined ? input.pauseReason : existing.pause_reason, now, input.dramaId);
        }
        return this.get(input.dramaId)!;
    }

    setStatus(dramaId: string, status: PipelineStatus, pauseReason?: string | null) {
        const now = new Date().toISOString();
        if (pauseReason === undefined) {
            this.db.prepare("UPDATE drama_pipelines SET status=?, revision=revision+1, updated_at=? WHERE drama_id=?").run(status, now, dramaId);
        } else {
            this.db.prepare("UPDATE drama_pipelines SET status=?, pause_reason=?, revision=revision+1, updated_at=? WHERE drama_id=?").run(status, pauseReason, now, dramaId);
        }
    }

    touch(dramaId: string) {
        this.db.prepare("UPDATE drama_pipelines SET last_tick_at=? WHERE drama_id=?").run(new Date().toISOString(), dramaId);
    }

    /**
     * 跨实例行级租约：SQLite 单语句 UPDATE 在写锁下串行，changes===1 才算拿到。
     * 与进程内 leases 分层：这里防多实例双推，内存层只做本进程的 tick 节流。
     */
    tryAcquireLease(dramaId: string, owner: string, ttlMs: number): string | null {
        const now = Date.now();
        const token = `${owner}:${now}:${Math.random().toString(36).slice(2)}`;
        const until = new Date(now + ttlMs).toISOString();
        const changed = this.db.prepare(
            "UPDATE drama_pipelines SET lease_owner=?, lease_token=?, lease_until=? WHERE drama_id=? AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until < ?)"
        ).run(owner, token, until, dramaId, new Date(now).toISOString());
        return changed.changes === 1 ? token : null;
    }

    /** An expired lease must be reacquired through tryAcquireLease, never revived. */
    renewLease(dramaId: string, owner: string, token: string, ttlMs: number): boolean {
        const now = Date.now();
        const changed = this.db.prepare(
            "UPDATE drama_pipelines SET lease_until=? WHERE drama_id=? AND lease_owner=? AND lease_token=? AND lease_until >= ?"
        ).run(new Date(now + ttlMs).toISOString(), dramaId, owner, token, new Date(now).toISOString());
        return changed.changes === 1;
    }

    releaseLease(dramaId: string, owner: string, token: string): void {
        if (!owner || !token) return;
        this.db.prepare("UPDATE drama_pipelines SET lease_owner=NULL, lease_token=NULL, lease_until=NULL WHERE drama_id=? AND lease_owner=? AND lease_token=?")
            .run(dramaId, owner, token);
    }

    running(limit = 20): PipelineRow[] {
        return this.db.prepare("SELECT * FROM drama_pipelines WHERE status='running' ORDER BY last_tick_at ASC LIMIT ?").all(limit) as PipelineRow[];
    }

    all(): PipelineRow[] {
        return this.db.prepare("SELECT * FROM drama_pipelines ORDER BY updated_at DESC").all() as PipelineRow[];
    }

    // ── 闸门放行记录（持久化；重启后恢复） ──────────────────────────────
    /** kind='approve' → target=episodeId；kind='release' → target=媒体 target。幂等。 */
    addApproval(dramaId: string, kind: "approve" | "release", target: string): void {
        this.db.prepare("INSERT OR IGNORE INTO drama_pipeline_approvals(drama_id,kind,target,created_at) VALUES(?,?,?,?)")
            .run(dramaId, kind, target, new Date().toISOString());
    }

    /** 撤销放行（审批被制作稿显式撤回时调用；幂等，不影响其它目标）。 */
    removeApproval(dramaId: string, kind: "approve" | "release", target: string): void {
        this.db.prepare("DELETE FROM drama_pipeline_approvals WHERE drama_id=? AND kind=? AND target=?")
            .run(dramaId, kind, target);
    }

    /** 读回某剧目某类闸门的全部放行目标（持久化真值，供 status/重启恢复用）。 */
    approvalTargets(dramaId: string, kind: "approve" | "release"): string[] {
        const rows = this.db.prepare("SELECT target FROM drama_pipeline_approvals WHERE drama_id=? AND kind=? ORDER BY created_at ASC").all(dramaId, kind) as Array<{ target: string }>;
        return rows.map(row => row.target);
    }

    /** 供自恢复用：某剧目是否已持久化了某条放行。 */
    hasApproval(dramaId: string, kind: "approve" | "release", target: string): boolean {
        return Boolean(this.db.prepare("SELECT 1 FROM drama_pipeline_approvals WHERE drama_id=? AND kind=? AND target=?").get(dramaId, kind, target));
    }

    // ── jobs ─────────────────────────────────────────────────────────────
    /** 幂等入队：dedupe_key 已存在则跳过，返回是否新建。 */
    enqueue(input: {
        id: string; dramaId: string; episodeId?: string | null; kind: string; stage: string;
        priority?: number; dedupeKey: string; label?: string; payload?: Record<string, unknown>;
    }): boolean {
        const now = new Date().toISOString();
        if (this.db.prepare("SELECT 1 FROM drama_pipeline_jobs WHERE dedupe_key=?").get(input.dedupeKey)) return false;
        this.db.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,0,?,?,?,'[]',?,?)")
            .run(input.id, input.dramaId, input.episodeId ?? null, input.kind, input.stage, input.priority ?? 0, input.dedupeKey, input.label ?? "", JSON.stringify(input.payload ?? {}), now, now);
        return true;
    }

    /** 原子领取一条 queued job（集号 ASC、priority DESC、created_at ASC）。领取即清掉暂停留下的 error。 */
    claim(dramaId: string): JobRow | undefined {
        const row = this.db.prepare("SELECT * FROM drama_pipeline_jobs WHERE drama_id=? AND status='queued' ORDER BY COALESCE(json_extract(payload_json, '$.episodeNumber'), 999999) ASC, priority DESC, created_at ASC LIMIT 1").get(dramaId) as JobRow | undefined;
        return row ? this.claimById(row.id, row) : undefined;
    }

    /**
     * 原子领取。调度期间有人换了恢复凭证、改成 directWrite 或重建作业时，
     * 不得按旧快照放行。updated_at 只有毫秒精度，不能代替任务、载荷和归属校验。
     */
    claimById(id: string, observed?: JobRow, accountLimit?: number): JobRow | undefined {
        if (observed && (observed.id !== id || observed.status !== "queued")) return;
        const now = new Date().toISOString();
        const guard = observed ? " AND " + snapshotWhere : "";
        const args = observed ? snapshotValues(observed) : [];
        const capacityGuard = accountLimit === undefined ? "" : ` AND ${accountOccupancySql} < ?`;
        // UPDATE owns the SQLite write lock before evaluating occupancy. Different
        // schedulers (even on different dramas) cannot claim the same last slot.
        return this.db.prepare(`UPDATE drama_pipeline_jobs
            SET status='running', attempt=attempt+1, started_at=?, finished_at=NULL, error=NULL, updated_at=?
            WHERE id=? AND status='queued'${guard}${capacityGuard} RETURNING *`).get(now, now, id, ...args, ...(accountLimit === undefined ? [] : [accountLimit])) as JobRow | undefined;
    }

    isCurrentJob(observed: JobRow): boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM drama_pipeline_jobs WHERE id=? AND status=? AND ${snapshotWhere}`)
            .get(observed.id, observed.status, ...snapshotValues(observed)));
    }

    /**
     * HTTP 对账返回后再加写锁。只允许同步写入，状态、重试时间、attempt 记录与事件共同提交。
     * 一旦换任务、撤回、暂停或直写已收敛，旧结果整批丢弃。
     */
    episodeReceipt(operationId: string, hash: string) {
        const row = this.db.prepare("SELECT scope, request_hash, receipt_json FROM drama_operation_receipts WHERE operation_id=?")
            .get(operationId) as { scope: string; request_hash: string; receipt_json: string } | undefined;
        if (!row) return;
        if (row.scope !== "pipeline.episode" || row.request_hash !== hash) throw new Error("本次操作编号已用于其他请求");
        return { ...JSON.parse(row.receipt_json), replayed: true };
    }

    admitEpisode(operationId: string, hash: string, apply: () => Record<string, unknown>) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const prior = this.episodeReceipt(operationId, hash);
            const result = prior ?? apply();
            if (!prior) this.db.prepare("INSERT INTO drama_operation_receipts(operation_id,scope,request_hash,receipt_json,created_at) VALUES (?,'pipeline.episode',?,?,?)")
                .run(operationId, hash, JSON.stringify(result), new Date().toISOString());
            this.db.exec("COMMIT");
            return result;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    episodeOwner(dramaId: string, episodeId: string) {
        return this.db.prepare("SELECT episode_number,canvas_id FROM drama_episodes WHERE id=? AND drama_id=?")
            .get(episodeId, dramaId) as { episode_number: number; canvas_id: string } | undefined;
    }

    episodeRenderPending(episodeId: string) {
        return !!this.db.prepare("SELECT 1 FROM drama_pipeline_jobs WHERE episode_id=? AND stage='render' AND status IN ('queued','running') AND json_type(payload_json,'$.episodeRun')='object'").get(episodeId);
    }

    scopedRenders(dramaId: string) {
        return this.db.prepare("SELECT * FROM drama_pipeline_jobs WHERE drama_id=? AND stage='render' AND json_extract(payload_json,'$.episodeOnly')=1 ORDER BY created_at")
            .all(dramaId) as JobRow[];
    }

    finishEpisodeScope(dramaId: string) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const rows = this.scopedRenders(dramaId);
            if (rows.length && this.get(dramaId)?.status === "running" && rows.every(row => row.status !== "queued" && row.status !== "running")
                && !dispatchScope(rows, job => this.jobPayload(job)).outstanding(this.listJobs(dramaId, ["queued", "running"]))) {
                const prior = this.jobPayload(rows[0]);
                for (const row of rows) this.setJobRecovery(row.id, { episodeOnly: undefined });
                if (typeof prior.previousStatus !== "string") {
                    // 剧目此前从未起过流水线（draft）：整集跑完回到未开始，不冒充整部已完成。
                    this.db.prepare("DELETE FROM drama_pipelines WHERE drama_id=?").run(dramaId);
                } else {
                    this.setStatus(dramaId, prior.previousStatus === "paused" ? "paused" : "completed",
                        typeof prior.previousPause === "string" ? prior.previousPause : null);
                }
            }
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    commitCurrentJob(observed: JobRow, apply: () => boolean): boolean {
        if (this.db.isTransaction) {
            if (!this.isCurrentJob(observed) || !apply()) throw new Error("作业已变化，整集入队已回滚");
            return true;
        }
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const accepted = this.isCurrentJob(observed) && apply();
            this.db.exec(accepted ? "COMMIT" : "ROLLBACK");
            return accepted;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /** 任务号与回收凭证同时写入；暂停或被直写接管的行不再归本地执行所有。 */
    markRunning(id: string, taskId: string | null) {
        const row = this.job(id);
        if (!row || row.status !== "running") return;
        const payload = this.jobPayload(row);
        if (payload.directWrite) return;
        let encoded = row.payload_json;
        if (taskId) {
            const recoveryFingerprint = createHash("sha256")
                .update(JSON.stringify({ stage: row.stage, kind: row.kind, payload }))
                .digest("hex");
            encoded = JSON.stringify({ ...payload, recoveryTaskId: taskId, recoveryStage: row.stage, recoveryFingerprint });
        }
        this.db.prepare(`UPDATE drama_pipeline_jobs SET task_id=?, payload_json=?, updated_at=?
            WHERE id=? AND status='running' AND ${snapshotWhere}`)
            .run(taskId, encoded, new Date().toISOString(), id, ...snapshotValues(row));
    }

    /**
     * 段级记录行（P4）状态更新：由集级 prompts/video 作业执行时逐段写回，
     * 不经过 dispatch 领取。started_at 在首次 running 时落，终态写 finished_at。
     */
    setSegmentJobState(id: string, status: "running" | "succeeded" | "failed", error: string | null, taskId: string | null, at: string) {
        const existing = this.job(id);
        if (!existing || this.jobPayload(existing).directWrite) return;
        const started = existing.started_at || at;
        const finished = status === "running" ? null : at;
        this.db.prepare(`UPDATE drama_pipeline_jobs SET status=?, error=?, task_id=?, started_at=?, finished_at=?, updated_at=?
            WHERE id=? AND status=? AND ${snapshotWhere}`)
            .run(status, error, taskId ?? existing.task_id, started, finished, at, id, existing.status, ...snapshotValues(existing));
    }

    /**
     * 追加一条逐次尝试记录 {at, attempt?, error?, result?}：读改写，保留最近 20 条。
     * 成功与失败共用同一格式，前端队列详情按它逐条列出每次尝试的原因与时间。
     */
    private appendAttempt(id: string, entry: Record<string, unknown>) {
        const row = this.db.prepare("SELECT attempts_json FROM drama_pipeline_jobs WHERE id=?").get(id) as { attempts_json?: string } | undefined;
        const parsed = parseJson(row?.attempts_json, []);
        const attempts = Array.isArray(parsed) ? parsed : [];
        attempts.push(entry);
        this.db.prepare("UPDATE drama_pipeline_jobs SET attempts_json=? WHERE id=?").run(JSON.stringify(attempts.slice(-20)), id);
    }

    succeed(id: string, result: Record<string, unknown>) {
        const now = new Date().toISOString();
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='succeeded', finished_at=?, updated_at=? WHERE id=?").run(now, now, id);
        const row = this.db.prepare("SELECT attempt FROM drama_pipeline_jobs WHERE id=?").get(id) as { attempt?: number } | undefined;
        this.appendAttempt(id, { at: now, attempt: Number(row?.attempt || 0), result });
    }

    /** 孤儿对账预检：同集同 kind 是否另有更新的终态/活动行指向同一 segmentId（改派复活行）。
     *  段重拆后旧行（旧 index 键）与新行（当前 index 键）可并存且 segmentId 相同；
     *  孤儿收敛必须避开已被新行接管的旧行队列位，避免把活段的排队当孤儿作废。 */
    hasNewerSegmentPeer(dramaId: string, episodeId: string, kind: string, segmentId: string, excludeId: string, afterUpdatedAt: string): boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM drama_pipeline_jobs
            WHERE drama_id=? AND episode_id=? AND kind=? AND id<>? AND updated_at>?
            AND status IN ('queued','running','succeeded','failed')
            AND CAST(json_extract(payload_json, '$.segmentId') AS TEXT)=? LIMIT 1`)
            .get(dramaId, episodeId, kind, excludeId, afterUpdatedAt, segmentId));
    }

    /** 追加尝试留痕（对账作废等）：复用 succeed/fail 的 attempts_json 格式，仅追加一条 error 记录。 */
    appendAttemptRecord(id: string, entry: Record<string, unknown>): void { this.appendAttempt(id, entry); }

    /** The queued row and its matching display state settle together. A later
     * attempt or terminal editor state owns its own revision and is untouched. */
    settlePendingDirectPrompt(job: JobRow, taskId: string, error: string | null): boolean {
        if (!this.db.prepare("SELECT 1 FROM drama_episodes WHERE id=? AND drama_id=?").get(job.episode_id, job.drama_id)) return false;
        const id = String(this.jobPayload(job).segmentId || "");
        this.db.prepare(`UPDATE episode_segment_prompt_states SET prompt_status=?, prompt_error=?, updated_at=?
            WHERE episode_id=? AND segment_id=? AND COALESCE(task_id,'')=? AND prompt_status IN ('queued','running')`)
            .run(error ? "failed" : "ready", error, new Date().toISOString(), job.episode_id, id, taskId);
        return true;
    }

    /** Update only the still-pending prompt owned by this exact canvas receipt. */
    settleDirectPromptFailure(job: JobRow, receipt: { id?: string; projectId?: string; segmentId?: string }, error: string): boolean {
        // Old receipts may have no location. They can close the queue row,
        // but are never enough evidence to change the current prompt state.
        if (!receipt.id || !receipt.projectId || !receipt.segmentId) return true;
        const payload = this.jobPayload(job);
        if (receipt.segmentId !== payload.segmentId || !this.db.prepare(
            "SELECT 1 FROM drama_episodes WHERE id=? AND drama_id=? AND canvas_id=?"
        ).get(job.episode_id, job.drama_id, receipt.projectId)) return false;
        this.db.prepare(`UPDATE episode_segment_prompt_states SET prompt_status='failed', prompt_error=?, updated_at=?
            WHERE episode_id=? AND segment_id=? AND task_id=? AND prompt_status IN ('queued','running')`)
            .run(error, new Date().toISOString(), job.episode_id, receipt.segmentId, receipt.id);
        return true;
    }

    /** 回填 queued 作业的运行任务号（直写对账：任务仍在跑时补齐，供 updateTask 同步命中）。 */
    backfillTaskId(id: string, taskId: string): void {
        this.db.prepare("UPDATE drama_pipeline_jobs SET task_id=?, updated_at=? WHERE id=? AND status='queued'").run(taskId, new Date().toISOString(), id);
    }

    /** 取消单条作业：终态 canceled，不再被调度；保留 attempts_json 供追溯。 */
    cancelById(id: string): boolean {
        const now = new Date().toISOString();
        const changed = this.db.prepare("UPDATE drama_pipeline_jobs SET status='canceled', error=NULL, task_id=NULL, finished_at=?, updated_at=? WHERE id=? AND status IN ('queued','running')").run(now, now, id);
        return Number(changed.changes || 0) === 1;
    }

    /**
     * 用户取消：只作用于排队作业（影策 CancelQueuedDramaJobs）。
     * 已派发任务由任务中心按自己的终态收尾，不能在这里写假 canceled 或清掉 task_id 凭证。
     */
    cancelQueuedById(id: string): boolean {
        const now = new Date().toISOString();
        const changed = this.db.prepare(
            "UPDATE drama_pipeline_jobs SET status='canceled', error=NULL, finished_at=?, updated_at=? WHERE id=? AND status='queued'"
        ).run(now, now, id);
        return Number(changed.changes || 0) === 1;
    }

    /** 失败：终态错误照旧写 error；同时把本次失败（含第几次）追加进 attempts_json，供事后排查。 */
    fail(id: string, error: string) {
        const now = new Date().toISOString();
        const message = String(error).slice(0, 2000);
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='failed', error=?, finished_at=?, updated_at=? WHERE id=?").run(message, now, now, id);
        const row = this.db.prepare("SELECT attempt FROM drama_pipeline_jobs WHERE id=?").get(id) as { attempt?: number } | undefined;
        this.appendAttempt(id, { at: now, attempt: Number(row?.attempt || 0), error: message });
    }

    /** 熔断终态：failed 且 attempt 顶到硬上限，使 retryFailed/launchJob 都不再重排（等人工介入）。 */
    failCircuit(id: string, error: string, attempt: number) {
        const now = new Date().toISOString();
        const message = String(error).slice(0, 2000);
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='failed', error=?, attempt=?, finished_at=?, updated_at=? WHERE id=?")
            .run(message, attempt, now, now, id);
        this.appendAttempt(id, { at: now, attempt, error: message });
    }

    /**
     * 退回 queued。created_at 是队列 FIFO 的排序键（listJobs/claim 按 priority DESC、created_at ASC），
     * 重新入队必须取新时间戳，否则重试作业仍占旧槽位，插到后来真正先提交的同阶段作业前面。
     * error 照旧清掉：队列的失败分桶/排序都看 error，留着会把退避中的重试作业误判成失败终态；
     * 失败原因由 attempts_json 保留，在队列详情的「尝试记录」里可见。
     */
    requeue(id: string) {
        const now = new Date().toISOString();
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', error=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=? WHERE id=?").run(now, now, id);
    }

    /**
     * 启动自愈用的查询：找出「资源占用熔断」且已经过时（早于 olderThanMs）的作业。
     * 熔断设计上等占用任务结束或人工介入，但占用任务随进程重启消失后没人会解除它。
     */
    staleBusyCircuits(olderThanMs: number): Array<{ id: string; dramaId: string; updatedAt: string; error: string }> {
        const cutoff = new Date(Date.now() - olderThanMs).toISOString();
        const rows = this.db.prepare(
            "SELECT id, drama_id, updated_at, error FROM drama_pipeline_jobs WHERE status='failed' AND error LIKE 'RESOURCE_BUSY_CIRCUIT:%' AND updated_at < ?",
        ).all(cutoff) as Array<{ id: string; drama_id: string; updated_at: string; error: string }>;
        return rows.map((row) => ({ id: row.id, dramaId: row.drama_id, updatedAt: row.updated_at, error: String(row.error || "") }));
    }

    episodeCanvas(dramaId: string, episodeId: string): string {
        return String(this.db.prepare("SELECT canvas_id FROM drama_episodes WHERE drama_id=? AND id=?").get(dramaId, episodeId)?.canvas_id || "");
    }

    /** 任务当前状态（占用任务是否还在跑）；查不到返回空串。 */
    taskStatus(taskId: string): string {
        if (!taskId) return "";
        const row = this.db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status?: string } | undefined;
        return String(row?.status || "").toLowerCase();
    }

    /** 手动/分级重试：退回 queued 且重置 attempt，让重跑从干净计数开始（避免历史 attempt 累加触发硬上限死循环）。 */
    requeueForRetry(target: string | JobRow, cast?: JobRow): boolean {
        const now = new Date().toISOString();
        // Explicit generation/reset commands still use IDs. Failed retries must compare both
        // the executor and (for a reference image) its display row in the same UPDATE.
        const where = typeof target === "string" ? "id=?" : retryWhere;
        const args = typeof target === "string" ? [target] : retryValues(target);
        const display = cast ? ` AND EXISTS (SELECT 1 FROM drama_pipeline_jobs WHERE ${retryWhere})` : "";
        return this.db.prepare(`UPDATE drama_pipeline_jobs SET status='queued', error=NULL, attempt=0,
            task_id=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=? WHERE ${where}${display}`)
            .run(now, now, ...args, ...(cast ? retryValues(cast) : [])).changes === 1;
    }

    /**
     * 用户暂停：把本剧目所有 running 作业退回 queued（保留 dedupe/阶段依赖与恢复点），
     * attempt 回退一格（取消不是作业失败，不该消耗重试次数），task_id 清空避免恢复时误用旧任务号，
     * error 记暂停原因供前端/status 辨认。返回被退回的作业数。
     */
    pauseRunning(dramaId: string, reason = "paused_by_user"): number {
        const now = new Date().toISOString();
        const changed = this.db.prepare(
            "UPDATE drama_pipeline_jobs SET status='queued', error=?, attempt=MAX(0,attempt-1), task_id=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=? WHERE drama_id=? AND status='running'",
        ).run(reason, now, now, dramaId);
        return Number(changed.changes || 0);
    }

    /**
     * 单条在跑作业退回可恢复排队：暂停时执行 Promise 迟到的结果不得把作业写成 succeeded/failed。
     * 只对仍处于 running 的行生效，已被 pauseRunning 退回的作业保持原样（幂等）。
     */
    markPaused(id: string, reason = "paused_by_user"): boolean {
        const now = new Date().toISOString();
        const changed = this.db.prepare(
            "UPDATE drama_pipeline_jobs SET status='queued', error=?, attempt=MAX(0,attempt-1), task_id=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=? WHERE id=? AND status='running'",
        ).run(reason, now, now, id);
        return Number(changed.changes || 0) === 1;
    }

    /**
     * 进程重启后，内存中的执行 Promise 随之消失，但数据库里的 job 仍是 running，
     * 后续阶段因前置依赖未 succeeded 永远无法入队（队列整体卡死）。
     * 只回收超过 TTL 且没有正式任务号的 running 作业。已派发作业必须等同一任务对账。
     * TTL 取 30 分钟，大于正常单作业耗时，避免误伤真正在跑的长任务。
     */
    recoverStaleRunning(dramaId: string, ttlMs: number, locallyRunning: ReadonlySet<string> = new Set()): number {
        const cutoff = new Date(Date.now() - ttlMs).toISOString();
        const at = new Date().toISOString();
        const changed = this.db.prepare(`UPDATE drama_pipeline_jobs
            SET status='queued', error=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=?
            WHERE drama_id=? AND status='running' AND COALESCE(task_id,'')='' AND ${occupiesSql}
                AND (kind <> 'render' OR COALESCE(json_extract(payload_json, '$.renderSubmissionPending'), 0) = 0)
                AND (started_at IS NULL OR started_at < ?)
                AND id NOT IN (SELECT value FROM json_each(?))`).run(at, at, dramaId, cutoff, JSON.stringify([...locallyRunning]));
        return Number(changed.changes);
    }

    cancelQueued(dramaId: string) {
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='canceled', finished_at=?, updated_at=? WHERE drama_id=? AND status IN ('queued','running')").run(new Date().toISOString(), new Date().toISOString(), dramaId);
    }

    /**
     * 按章改编重拆镜：把本集全部阶段作业（script/assets/prompts/video/render）原子重置为 queued，
     * 对齐影策 CancelQueuedDramaJobs + requestDramaWork。dedupe_key 不变，重排不会堆重复作业；
     * 清掉 task_id/attempt/error/退避起点，让重跑从干净态开始。可选 scriptPatch 透传本次改编指令
     * （前端按章编辑后计算的 instruction/model 写进 script job payload，runScript 真消费）。
     * 返回被重置的作业数；没有作业时返回 0（调用方再走 plan 幂等补齐）。
     */
    /** 删除本集所有段级作业（P4）：重新改编后段数/段 ID 会变，旧段作业带过时 segmentId 不能复用。 */
    deleteSegmentJobsForEpisode(dramaId: string, episodeId: string): number {
        const result = this.db.prepare("DELETE FROM drama_pipeline_jobs WHERE drama_id=? AND episode_id=? AND kind IN ('segment_prompt','segment_video')").run(dramaId, episodeId);
        return Number(result.changes);
    }

    resetJobsForEpisode(dramaId: string, episodeId: string, scriptPatch?: Record<string, unknown>): number {
        // 直写行（payload.directWrite）不属于流水线：重编/重排不得把它重置为 queued 被调度领取，也不得清掉任务号。
        const rows = this.listJobs(dramaId).filter(job => job.episode_id === episodeId && !this.jobPayload(job).directWrite);
        const now = new Date().toISOString();
        // attempts_json 一并清空：重新改编是全新一次尝试，旧失败的逐次记录（含修复前的 400）
        // 若留在作业里，队列详情会把它们当当前错误反复列出，看起来像「猛猛报错」。
        const update = this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', error=NULL, attempt=0, task_id=NULL, started_at=NULL, finished_at=NULL, attempts_json='[]', payload_json=?, created_at=?, updated_at=? WHERE id=?");
        for (const job of rows) {
            const payload = this.resetPayload(job, scriptPatch);
            update.run(JSON.stringify(payload), now, now, job.id);
        }
        return rows.length;
    }

    /** 显式重拆/重排产生新输入，与失败后仅重试原成片写回不同。 */
    private resetPayload(job: JobRow, scriptPatch?: Record<string, unknown>) {
        const payload = this.jobPayload(job);
        delete payload.episodeRun;
        delete payload.episodeOnly;
        delete payload.renderTargets;
        if (job.kind === "render") {
            delete payload.renderSubmissionPending;
            delete payload.renderKey;
            delete payload.renderInput;
            delete payload.renderRecoveryTaskId;
            delete payload.renderRecoveryStorageKey;
            delete payload.recoveryTaskId;
            delete payload.recoveryStage;
            delete payload.recoveryFingerprint;
            delete payload.awaitingObservationForTaskId;
        }
        return scriptPatch && job.stage === "script" ? { ...payload, ...scriptPatch } : payload;
    }

    /**
     * 重写提示词后的下游重排：只把本集指定阶段的作业重置为 queued，不动其它阶段。
     * 对齐影策 invalidateDramaSegment：提示词改了，用旧提示词生成的 video/render 必须作废重跑，
     * 但 script/assets 已完成的不该被牵连。dedupe_key 保留，重排不堆重复作业。
     */
    resetJobsForEpisodeStages(dramaId: string, episodeId: string, stages: string[], scriptPatch?: Record<string, unknown>): number {
        const wanted = new Set(stages);
        const rows = this.listJobs(dramaId).filter(job => job.episode_id === episodeId && wanted.has(job.stage) && !this.jobPayload(job).directWrite);
        const now = new Date().toISOString();
        // 与 resetJobsForEpisode 同口径：重排后的阶段作业从干净尝试记录开始。
        const update = this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', error=NULL, attempt=0, task_id=NULL, started_at=NULL, finished_at=NULL, attempts_json='[]', payload_json=?, created_at=?, updated_at=? WHERE id=?");
        for (const job of rows) {
            const payload = this.resetPayload(job, scriptPatch);
            update.run(JSON.stringify(payload), now, now, job.id);
        }
        return rows.length;
    }

    /**
     * 按集号优先、集内按阶段（priority DESC）排序：兑现设置页「排队顺序先按集号」的口径。
     * 影策是每集独立阶段机，不是全剧先 script 再全剧 assets；集号从 payload 真值取，
     * 没有集号的手工/旧作业排在有集号的作业之后，避免凭空抢到队首。
     */
    /**
     * 跨剧目统计 running 作业（对齐影策 syncJobs 按池累加 running）。
     * 返回 kind 计数，供调度器从 DB 真值重建并发计数——进程重启/多实例不再各自从 0 计。
     */
    /** 阶段3计数单源：按 drama_id GROUP BY status。段记录展示行（attempt=0 且从未派发领取的 segment_prompt/segment_video 行）与真作业同表同行（阶段2统一作业行），故计数直接按状态聚合，不再另行排除——双计已在写入侧消除（记录行即作业行）。displayRows 仅供诊断拆分。 */
    jobCountsByDrama(dramaId: string): { running: number; queued: number; succeeded: number; failed: number; byStatus: Record<string, number> } {
        const rows = this.db.prepare("SELECT status, COUNT(*) AS c FROM drama_pipeline_jobs WHERE drama_id=? GROUP BY status").all(dramaId) as Array<{ status: string; c: number }>;
        const byStatus: Record<string, number> = {};
        for (const r of rows) byStatus[String(r.status)] = Number(r.c || 0);
        return { running: byStatus.running || 0, queued: byStatus.queued || 0, succeeded: byStatus.succeeded || 0, failed: byStatus.failed || 0, byStatus };
    }
    runningCounts(): Array<{ kind: string; count: number }> {
        return this.db.prepare(
            `SELECT kind, COUNT(*) AS count FROM drama_pipeline_jobs WHERE status='running' AND ${occupiesSql} GROUP BY kind`
        ).all() as Array<{ kind: string; count: number }>;
    }
    /** 占池运行作业明细（跨剧目）：池等待文案要带占用者归属；与 runningCounts 同 WHERE 同口径。 */
    runningOccupants(): Array<PoolOccupant> {
        // 测试库只建流水线三表；剧目/文件夹表缺失时退化为无名字查询，归属文案落到 dramaId。
        const named = Number(this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('drama_projects','canvas_folders')").get()?.n || 0) === 2;
        const join = named
            ? "LEFT JOIN drama_projects p ON p.folder_id = j.drama_id LEFT JOIN canvas_folders f ON f.id = p.folder_id"
            : "";
        const nameExpr = named ? "f.name" : "NULL";
        return this.db.prepare(
            `SELECT j.kind, j.drama_id AS dramaId, j.episode_id AS episodeId,
                    COALESCE(NULLIF(j.label, ''), j.kind) AS label,
                    j.started_at AS startedAt,
                    json_extract(j.payload_json, '$.episodeNumber') AS episodeNumber,
                    ${nameExpr} AS dramaName
             FROM drama_pipeline_jobs j
             ${join}
             WHERE j.status='running' AND ${occupiesSql}
             ORDER BY j.started_at`
        ).all().map((row) => {
            const episode = Number((row as Record<string, unknown>).episodeNumber);
            return {
                kind: String((row as Record<string, unknown>).kind || ""),
                dramaId: String((row as Record<string, unknown>).dramaId || ""),
                dramaName: String((row as Record<string, unknown>).dramaName || ""),
                label: String((row as Record<string, unknown>).label || ""),
                episodeNumber: Number.isFinite(episode) && episode > 0 ? episode : null,
                startedAt: (row as Record<string, unknown>).startedAt == null ? null : String((row as Record<string, unknown>).startedAt),
            } as PoolOccupant;
        }) as Array<PoolOccupant>;
    }

    /** Authoritative confirmation must share the enclosing recovery CAS transaction. */
    holdMissingTaskReceipt(job: JobRow, taskId: string): boolean {
        if (job.status !== "running" || job.task_id !== taskId) return false;
        return this.db.prepare(`UPDATE drama_pipeline_jobs
            SET payload_json=json_set(payload_json,'$.receiptMissingForTaskId',?,'$.awaitingObservationForTaskId',?), updated_at=?
            WHERE id=? AND status='running' AND ${snapshotWhere}
            AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=?)`)
            .run(taskId, taskId, new Date().toISOString(), job.id, ...snapshotValues(job), taskId).changes === 1;
    }

    /** Called under commitCurrentJob's SQLite write lock after the local reader returned null.
     * The frozen standalone command must prove ownership; a remote 404, a mutable Clip index,
     * an unbound pre-POST key, or a partial group cannot authorize retiring that attempt. */
    settleAbsentStandaloneVideo(job: JobRow, taskId: string, expiredHold: boolean): boolean {
        if (job.kind !== "segment_video" || job.status !== "running" || job.task_id !== taskId || !job.episode_id) return false;
        const payload = this.jobPayload(job), frozen = readVideoSubmission(payload);
        if (!frozen?.targetId || frozen.groupMembers || frozen.command.idempotencyKey !== taskId
            || !Array.isArray(frozen.command.segmentIds) || frozen.command.segmentIds.length !== 1
            || frozen.command.segmentIds[0] !== frozen.command.segmentId) return false;
        const { projectId, nodeId, segmentId } = frozen.command;
        if (!this.db.prepare("SELECT 1 FROM drama_episodes WHERE id=? AND drama_id=? AND canvas_id=?")
            .get(job.episode_id, job.drama_id, projectId) || this.db.prepare("SELECT 1 FROM tasks WHERE id=?").get(taskId)) return false;
        const tombstone = this.db.prepare("SELECT kind,terminal_status FROM task_history_tombstones WHERE task_id=?").get(taskId);
        if ((tombstone && tombstone.kind !== "canvas-h3-run") || (!tombstone && !expiredHold)) return false;
        // Existing children may carry a recoverable paid result or a running engine request.
        // Keep their receipts attached; a missing parent must not assume it owns their output.
        let terminalChild = false;
        const children = this.db.prepare(`SELECT status,params_json,input_json FROM tasks WHERE
            (project_id=? AND node_id=? AND segment_id=?) OR status IN ('queued','running','awaiting_confirmation')`)
            .iterate(projectId, nodeId, segmentId);
        for (const child of children) {
            const params = parseStoredJson(child.params_json, null) as Record<string, unknown> | null;
            const input = parseStoredJson(child.input_json, null) as Record<string, unknown> | null;
            if (!params || !input) return false;
            if (params.parentTaskId !== taskId && input.parentTaskId !== taskId) continue;
            if (["queued","running","awaiting_confirmation"].includes(String(child.status))) return false;
            terminalChild = true;
        }
        const take = this.db.prepare(`SELECT v.storage_key,v.duration_ms,m.file_path,m.file_size FROM clip_video_versions v
            JOIN media_files m ON m.storage_key=v.storage_key AND m.mime_type LIKE 'video/%'
            WHERE v.episode_id=? AND v.clip_id=? AND v.kind='video' AND v.source='take' AND v.status='ready' AND v.source_task_id=?
            ORDER BY v.version DESC LIMIT 1`).get(job.episode_id, frozen.targetId, taskId);
        let media;
        try { media = typeof take?.file_path === "string" ? statSync(take.file_path, { throwIfNoEntry: false }) : undefined; }
        catch { return false; } // Temporarily unreadable storage is not proof of a lost take.
        const verified = media?.isFile() && media.size > 0 && media.size === take?.file_size;
        if (terminalChild && !verified) return false; // A child's result alone may only be the first pass.
        this.setJobRecovery(job.id, { videoSubmission: undefined, expectedWorkflowRevisions: undefined,
            manualForceRegenerate: false, awaitingObservationForTaskId: undefined, receiptMissingForTaskId: undefined, submissionReviewForTaskId: undefined });
        if (verified && take) {
            this.succeed(job.id, { recoveredFromTask: taskId, taskId, segmentId: frozen.targetId, nodeId,
                storageKey: take.storage_key, durationMs: take.duration_ms, source: "recorded_take" });
            this.log(job.drama_id, `本地父任务 ${taskId} 已不可查，核实本段原任务已登记的成片；未重提或更改当前选片`, "info", job.episode_id, job.id);
        } else {
            const log = latestClipVideoReceiptId(this.db, { projectId, nodeId, segmentId, taskId });
            const detail = tombstone ? `本地历史已清理，记录状态为 ${tombstone.terminal_status}` : "经再次核对，本地任务仍不存在";
            const error = `${VIDEO_RECEIPT_ARCHIVED}: 原任务 ${taskId} ${detail}；未核实本段成片，未重提，可重新生成${log ? `（原日志 ${log}）` : ""}`;
            this.fail(job.id, error);
            this.log(job.drama_id, error, "warn", job.episode_id, job.id);
        }
        return true;
    }

    /** A parked H3 parent is terminal locally but still fences its exact engine request. */
    holdUnverifiedVideoReceipt(job: JobRow, taskId: string): boolean {
        if (job.status !== "running" || job.kind !== "segment_video" || job.task_id !== taskId) return false;
        return this.db.prepare(`UPDATE drama_pipeline_jobs
            SET payload_json=json_set(payload_json,'$.submissionReviewForTaskId',?,'$.awaitingObservationForTaskId',?), updated_at=?
            WHERE id=? AND status='running' AND ${snapshotWhere} AND EXISTS (
                SELECT 1 FROM tasks WHERE id=? AND kind='canvas-h3-run' AND status='failed'
                AND json_extract(result_json, '$.phase')='awaiting_submission_reconciliation')`)
            .run(taskId, taskId, new Date().toISOString(), job.id, ...snapshotValues(job), taskId).changes === 1;
    }

    parkedReceiptDramaIds(): string[] {
        const rows = this.db.prepare(`SELECT DISTINCT j.drama_id FROM drama_pipeline_jobs j
            LEFT JOIN drama_pipelines p ON p.drama_id=j.drama_id
            WHERE COALESCE(p.status, 'draft')<>'running' AND (
                (p.drama_id IS NOT NULL AND j.status='running' AND COALESCE(j.task_id,'')<>'')
                OR (j.status IN ('queued','running') AND j.kind='segment_prompt' AND CASE WHEN json_valid(j.payload_json) THEN
                    json_extract(j.payload_json, '$.directWrite')=1
                    ELSE 0 END)
            )`)
            .all() as { drama_id: string }[];
        return rows.map(row => row.drama_id);
    }

    activeAccountCount(): number {
        return Number((this.db.prepare(`SELECT ${accountOccupancySql} AS n`).get() as { n: number }).n);
    }

    /** 读回所有仍有效的退避时间戳（job payload.retryAfter，未过期才返回）。 */
    pendingRetries(): Array<{ id: string; at: number }> {
        const rows = this.db.prepare(
            "SELECT id, payload_json FROM drama_pipeline_jobs WHERE status='queued'"
        ).all() as Array<{ id: string; payload_json: string }>;
        const now = Date.now();
        const out: Array<{ id: string; at: number }> = [];
        for (const row of rows) {
            const at = Number((parseJson(row.payload_json, {}) as Record<string, unknown>).retryAfter || 0);
            if (at > now) out.push({ id: row.id, at });
        }
        return out;
    }

    /** 退避时间持久化到 job payload（重启后仍遵守，不因进程内存丢失而立即重提）。 */
    setRetryAfter(id: string, at: number): void {
        this.setJobRecovery(id, { retryAfter: at });
    }

    listJobs(dramaId: string, statuses?: JobStatus[]): JobRow[] {
        const order = "ORDER BY COALESCE(json_extract(payload_json, '$.episodeNumber'), 999999) ASC, priority DESC, created_at ASC";
        if (statuses?.length) {
            const ph = statuses.map(() => "?").join(",");
            return this.db.prepare(`SELECT * FROM drama_pipeline_jobs WHERE drama_id=? AND status IN (${ph}) ${order}`).all(dramaId, ...statuses) as JobRow[];
        }
        return this.db.prepare(`SELECT * FROM drama_pipeline_jobs WHERE drama_id=? ${order}`).all(dramaId) as JobRow[];
    }

    /** Same ordering as listJobs, but load only a single episode's workbench segment rows. */
    listEpisodeSegmentJobs(dramaId: string, episodeId: string): JobRow[] {
        return this.db.prepare(`SELECT * FROM drama_pipeline_jobs
            WHERE drama_id=? AND episode_id=? AND kind IN ('segment_prompt', 'segment_video')
            ORDER BY COALESCE(json_extract(payload_json, '$.episodeNumber'), 999999) ASC, priority DESC, created_at ASC`)
            .all(dramaId, episodeId) as JobRow[];
    }

    /**
     * 该剧目仍存在的分集 ID。表不存在时返回 null（测试/旧库无法判定，调用方不过滤），
     * 不把「无分集」误当成「全部作业都失效」。
     */
    liveEpisodeIdsOrNull(dramaId: string): Set<string> | null {
        const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drama_episodes'").get();
        if (!table) return null;
        const rows = this.db.prepare("SELECT id FROM drama_episodes WHERE drama_id=?").all(dramaId) as Array<{ id: string }>;
        return new Set(rows.map((row) => row.id));
    }

    job(id: string): JobRow | undefined {
        return this.db.prepare("SELECT * FROM drama_pipeline_jobs WHERE id=?").get(id) as JobRow | undefined;
    }

    /** 按 provider taskId 反查所属流水线作业：任务终态事件到达时用它定位要唤醒的剧目。 */
    jobByTaskId(taskId: string): JobRow | undefined {
        if (!taskId) return undefined;
        return this.db.prepare("SELECT * FROM drama_pipeline_jobs WHERE task_id=? ORDER BY updated_at DESC LIMIT 1").get(taskId) as JobRow | undefined;
    }

    jobPayload(job: JobRow): Record<string, unknown> {
        return parseJson(job.payload_json, {}) as Record<string, unknown>;
    }

    /** C6：依赖未就绪时把作业退回 queued 且回退 attempt（不消耗重试次数），等上游就绪后下一轮重排。 */
    deferDependency(id: string): void {
        const now = new Date().toISOString();
        this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', attempt=MAX(0,attempt-1), error=NULL, started_at=NULL, finished_at=NULL, created_at=?, updated_at=? WHERE id=?")
            .run(now, now, id);
    }

    /** 幂等写 job 的恢复点（如 render 已合成成片的 storageKey）；重放时复用，避免二次提交 provider task。 */
    setJobRecovery(id: string, patch: Record<string, unknown>): void {
        const job = this.job(id);
        if (!job) return;
        const payload = { ...this.jobPayload(job), ...patch };
        this.db.prepare("UPDATE drama_pipeline_jobs SET payload_json=?, updated_at=? WHERE id=?")
            .run(JSON.stringify(payload), new Date().toISOString(), id);
    }

    // ── events（日志） ────────────────────────────────────────────────────
    log(dramaId: string, message: string, level = "info", episodeId?: string | null, jobId?: string | null) {
        this.db.prepare("INSERT INTO drama_pipeline_events(drama_id,job_id,episode_id,level,message,created_at) VALUES(?,?,?,?,?,?)")
            .run(dramaId, jobId ?? null, episodeId ?? null, level, String(message).slice(0, 1000), new Date().toISOString());
    }

    logs(dramaId: string, limit = 100): Array<Record<string, unknown>> {
        return this.db.prepare("SELECT * FROM drama_pipeline_events WHERE drama_id=? ORDER BY id DESC LIMIT ?").all(dramaId, limit) as Array<Record<string, unknown>>;
    }

    /**
     * 段级队列的生成日志真值（进程内直查 generation_logs，不走 HTTP 自调用）：
     * 自调用在重载/高负载下会被 terminated 整段打掉，整集的时间/模型/taskId 全空；
     * 本类与 BackendDatabase 同库（WAL 多连接），直查不受自调用存活影响。
     * 只取队列行需要的列（不解码 params/references/inputCounts 大列，prompt 直读 TEXT），
     * 按 segment_id 取最近一次（started_at 最新，与 HTTP summary 口径一致）。
     */
    latestGenerationLogsBySegment(projectId: string): Array<Record<string, unknown>> {
        if (!projectId) return [];
        return this.db.prepare(
            `WITH candidates AS (
                SELECT id, ROW_NUMBER() OVER (PARTITION BY node_id, segment_id ORDER BY started_at DESC, created_at DESC, id DESC) AS rank
                FROM generation_logs WHERE project_id=? AND segment_id IS NOT NULL AND segment_id<>''
                    AND platform NOT IN ('canvas-text','canvas-browser-script')
             )
             SELECT l.node_id, l.segment_id, l.status, l.workflow, l.model, l.task_mode, l.prompt, l.runtime_task_id,
                    l.started_at, l.finished_at, l.duration_ms, l.error, l.created_at
             FROM candidates JOIN generation_logs l ON l.id=candidates.id WHERE candidates.rank=1`
        ).all(projectId) as Array<Record<string, unknown>>;
    }

    /**
     * 按 runtimeTaskId 或其子任务精确取段视频日志（详情弹窗输入/产物）。
     * H3 父任务（canvas-h3-run）本身不写 generation_logs，日志记在子任务
     * （params.parentTaskId=父任务）上；只查 runtime_task_id=父任务会整段落空。
     * references/outputs 只投影展示必要字段（名称/类型/引用/storageKey/mimeType），
     * 不把完整输入文件内容或 params/workflowJson 带进队列响应。
     */
    generationLogForTask(taskId: string, target: { projectId: string; nodeId?: string; segmentId: string }): Record<string, unknown> | undefined {
        if (!taskId || !target.projectId || !target.segmentId) return;
        const id = latestClipVideoReceiptId(this.db, { ...target, taskId });
        if (!id) return;
        const row = this.db.prepare(
            `SELECT id, segment_id, status, workflow, model, task_mode, prompt, runtime_task_id, started_at, finished_at,
                    duration_ms, error, created_at, references_json, outputs_json, input_counts_json
             FROM generation_logs WHERE id=?`,
        ).get(id) as Record<string, unknown> | undefined;
        if (!row) return;
        return {
            ...row,
            references: slimMediaRefs(row.references_json),
            outputs: slimMediaRefs(row.outputs_json),
            inputCounts: parseStoredJson(row.input_counts_json, {}) as Record<string, unknown>,
            references_json: undefined,
            outputs_json: undefined,
            input_counts_json: undefined,
        };
    }

    /** 阶段游标：存 director.workflow.pipelineStages，但队列状态用本表 job.stage 聚合即可。 */
    stageCounts(dramaId: string): Record<string, number> {
        const rows = this.db.prepare("SELECT stage, COUNT(*) AS n FROM drama_pipeline_jobs WHERE drama_id=? GROUP BY stage").all(dramaId) as Array<{ stage: string; n: number }>;
        return Object.fromEntries(rows.map(r => [r.stage, r.n]));
    }
}

/**
 * 尾帧抽取后台 worker（影策 drama_tail_worker.go 的本地等价）。
 *
 * 职责边界：只从成片 storageKey 抽最后一帧 PNG、归档到 MediaStore、把 storageKey 写回该段
 * tailFrameAnchor（runtimeWrite）。绝不写 result/resultStorageKey/status/results——那是 Backend 任务回写的权威。
 * 与 h3-runner 现场抽取共存：worker 先抽好则 h3-runner 命中持久锚点不再 spawn ffmpeg；worker 未抽完则
 * h3-runner 现场兜底，行为与今天完全一致（sourceStorageKey CAS 保证旧片尾帧自动失效）。
 *
 * 入队由 db.writeBackH3Task 成功回写后调用 enqueueTailFrame（按成片 storageKey 幂等）。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BackendDatabase } from "../db.js";
import type { MediaStore } from "../stores/types.js";
import { mediaToolPath } from "../engine-contract/media-tools.js";
import { MEDIA_RECOVERY_DELAYS_MS, MEDIA_RECOVERY_WINDOW_MS } from "./media-recovery.js";

const LEASE_TTL_MS = 8 * 60_000;
const TICK_MS = 3_000;
const CONCURRENCY = 4;

type TailJob = {
    resource_key: string; project_id: string; node_id: string; segment_id: string;
    generation_log_id: string; source_storage_key: string; tail_storage_key: string;
    status: string; attempts: number; next_at: string; started_at: string; last_error: string | null;
    lease_owner: string | null; lease_token: string | null; lease_until: string | null;
};

/** 可注入的抽帧函数（测试用真 ffmpeg 或 mock）；返回归档后的 storageKey。 */
export type CaptureTail = (videoStorageKey: string, name: string) => Promise<{ storageKey: string }>;

function defaultCapture(db: BackendDatabase, media: MediaStore): CaptureTail {
    return (videoStorageKey, name) => new Promise((resolve, reject) => {
        const file = db.getMediaFile(videoStorageKey);
        const videoPath = file?.filePath;
        if (!videoPath || typeof videoPath !== "string") return reject(new Error(`尾帧源媒体未归档: ${videoStorageKey}`));
        const chunks: Buffer[] = [];
        const errors: Buffer[] = [];
        const child = spawn(mediaToolPath("ffmpeg"), [
            "-hide_banner", "-loglevel", "error", "-sseof", "-0.05", "-i", videoPath,
            "-frames:v", "1", "-vf", "scale='if(gt(iw,ih),min(768,iw),-2)':'if(gt(iw,ih),-2,min(768,ih))'",
            "-f", "image2pipe", "-vcodec", "png", "pipe:1",
        ], { stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        child.stderr.on("data", (chunk) => errors.push(Buffer.from(chunk)));
        child.once("error", reject);
        child.once("exit", (code) => {
            if (code !== 0 || !chunks.length) return reject(new Error(`截取尾帧失败: ${Buffer.concat(errors).toString("utf8").trim()}`));
            const stored = media.store(Buffer.concat(chunks), { name, mimeType: "image/png", category: "input" });
            resolve({ storageKey: stored.storageKey });
        });
    });
}

export class TailFrameWorker {
    private readonly owner = `tail:${process.pid}:${randomUUID()}`;
    private timer: ReturnType<typeof setInterval> | null = null;
    private running = 0;

    constructor(
        private readonly db: BackendDatabase,
        private readonly media: MediaStore,
        private readonly capture: CaptureTail = defaultCapture(db, media),
    ) {}

    /** 启动时把过期租约的 running 行改回 queued（token 不复用），范式同 h3-runner 的恢复重挂。 */
    reconcile(): number {
        const now = new Date().toISOString();
        return this.db.db.prepare(
            "UPDATE h3_tail_frame_jobs SET status='queued', lease_owner=NULL, lease_token=NULL, lease_until=NULL, updated_at=? WHERE status='running' AND (lease_until IS NULL OR lease_until < ?)"
        ).run(now, now).changes as number;
    }

    private claim(): TailJob | null {
        const now = new Date().toISOString();
        const token = `${this.owner}:${randomUUID()}`;
        const changed = this.db.db.prepare(`UPDATE h3_tail_frame_jobs
            SET status='running', lease_owner=?, lease_token=?, lease_until=?, attempts=attempts+1, updated_at=?
            WHERE resource_key=(
                SELECT resource_key FROM h3_tail_frame_jobs
                WHERE status='queued' AND next_at<=? ORDER BY next_at, created_at LIMIT 1
            ) AND status='queued' AND next_at<=? AND (lease_until IS NULL OR lease_until < ?)`)
            .run(this.owner, token, new Date(Date.now() + LEASE_TTL_MS).toISOString(), now, now, now, now);
        if (changed.changes !== 1) return null;
        return this.db.db.prepare("SELECT * FROM h3_tail_frame_jobs WHERE lease_token=?").get(token) as TailJob;
    }

    private release(row: TailJob, patch: Partial<TailJob>): void {
        const next = { ...row, ...patch };
        const changed = this.db.db.prepare(`UPDATE h3_tail_frame_jobs
            SET status=?, tail_storage_key=?, attempts=?, next_at=?, last_error=?, lease_owner=NULL, lease_token=NULL, lease_until=NULL, updated_at=?
            WHERE resource_key=? AND lease_owner=? AND lease_token=?`)
            .run(next.status, next.tail_storage_key, next.attempts, next.next_at, next.last_error,
                new Date().toISOString(), row.resource_key, this.owner, row.lease_token);
        if (changed.changes !== 1) {
            // 租约已被别人接管/超时：不写回，避免覆盖新持有者的结果。
            return;
        }
    }

    /** 处理一个抽取任务；返回是否真的处理了（供 tick 决定继续领取）。 */
    async runOne(): Promise<boolean> {
        if (this.running >= CONCURRENCY) return false;
        const job = this.claim();
        if (!job) return false;
        this.running += 1;
        try {
            // 写锚点前二次校验：视频 storageKey 仍是当前成片（旧片尾帧自动失效）。
            const project = this.db.getCanvasProject(job.project_id);
            const nodes = (project?.nodes || []) as Array<Record<string, unknown>>;
            const node = nodes.find((item) => String(item.id) === job.node_id);
            const metadata = (node?.metadata || {}) as Record<string, unknown>;
            const segments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
            const segment = segments.find((item) => String(item.id) === job.segment_id);
            if (!segment || String(segment.resultStorageKey || "") !== job.source_storage_key) {
                this.release(job, { status: "dead", last_error: "视频已更换，旧尾帧作废" });
                return true;
            }
            const anchor = segment.tailFrameAnchor as Record<string, unknown> | undefined;
            if (String(anchor?.storageKey || "") && String(anchor?.sourceStorageKey || "") === job.source_storage_key) {
                this.release(job, { status: "succeeded", tail_storage_key: String(anchor!.storageKey), last_error: null });
                return true;
            }
            const tail = await this.capture(job.source_storage_key, `h3-tail-${job.segment_id}.png`);
            // CAS 写锚点：只有当前段的 resultStorageKey 仍匹配才写，runtimeWrite 绕过共享包字段白名单。
            const fresh = this.db.getCanvasProject(job.project_id);
            const freshNodes = (fresh?.nodes || []) as Array<Record<string, unknown>>;
            const freshNode = freshNodes.find((item) => String(item.id) === job.node_id);
            const freshSegments = (((freshNode?.metadata || {}) as Record<string, unknown>).segments || []) as Array<Record<string, unknown>>;
            const freshSegment = freshSegments.find((item) => String(item.id) === job.segment_id);
            if (!freshSegment || String(freshSegment.resultStorageKey || "") !== job.source_storage_key) {
                this.release(job, { status: "dead", last_error: "回写前视频已更换" });
                return true;
            }
            this.db.applyCanvasProjectOperations(job.project_id, Number(fresh?.revision || 0), [{
                type: "update_h3_segment", nodeId: job.node_id, segmentId: job.segment_id,
                patch: { tailFrameAnchor: { storageKey: tail.storageKey, sourceStorageKey: job.source_storage_key, capturedAt: Date.now() } },
                expectedFields: { resultStorageKey: job.source_storage_key },
            }] as never, { runtimeWrite: true, source: { clientId: `tail:${randomUUID()}`, kind: "task", label: "尾帧抽取" } } as never);
            this.release(job, { status: "succeeded", tail_storage_key: tail.storageKey, last_error: null });
        } catch (error) {
            const attempts = Number(job.attempts || 0);
            const dead = attempts >= MEDIA_RECOVERY_DELAYS_MS.length || Date.now() - Date.parse(job.started_at) >= MEDIA_RECOVERY_WINDOW_MS;
            const delay = MEDIA_RECOVERY_DELAYS_MS[Math.min(attempts, MEDIA_RECOVERY_DELAYS_MS.length - 1)];
            this.release(job, {
                status: dead ? "dead" : "failed",
                last_error: String(error instanceof Error ? error.message : error).slice(0, 500),
                next_at: new Date(Date.now() + delay).toISOString(),
            });
        } finally {
            this.running -= 1;
        }
        return true;
    }

    /** 一个 tick：最多领取 CONCURRENCY 个，循环到没有可领的为止。 */
    async tick(): Promise<number> {
        let handled = 0;
        for (let i = 0; i < CONCURRENCY; i += 1) {
            if (!(await this.runOne())) break;
            handled += 1;
        }
        return handled;
    }

    start(): void {
        if (this.timer) return;
        this.reconcile();
        this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }
}

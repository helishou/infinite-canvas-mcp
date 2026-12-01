/**
 * 媒体恢复检查点（影策 task_media_recovery 的本地等价最小实现）。
 *
 * 核心不变量：上游结果已经拿到（result.media 里有真实 storageKey），但「保存/回写」失败时，
 * 先把结果凭证落进 task.params.mediaRecovery，再允许「同一 task 只重放回写」——
 * 不新建 task、不重新调用模型、不重复扣费（本地无计费订单，用这三个不变量等价达成影策的计费护栏）。
 *
 * 安全：checkpoint 只存本地 storageKey / 相对 /media 路径，绝不存签名 URL 或 base64（对齐影策 json:"-"）。
 */
import crypto from "node:crypto";

export const MEDIA_RECOVERY_DELAYS_MS = [15_000, 60_000, 180_000, 600_000] as const;
export const MEDIA_RECOVERY_WINDOW_MS = 20 * 60 * 1000;
export const MEDIA_RECOVERY_MANUAL_MAX = 3;
export const MEDIA_RECOVERY_MANUAL_COOLDOWN_MS = 60 * 1000;

export type MediaRecoveryItem = {
    /** 本地归档身份（权威凭证）；有它也就能从 MediaStore 重新解析文件。 */
    storageKey: string;
    mimeType: string;
    name?: string;
    size?: number;
};

export type MediaRecoveryCheckpoint = {
    version: 1;
    /** checkpoint 建立时间 = 恢复窗口起点。 */
    startedAt: number;
    attempts: number;
    manualAttempts: number;
    lastManualAt: number;
    items: MediaRecoveryItem[];
    /** 失败阶段，便于诊断文案（download/archive/register）。 */
    stage: string;
    /** 同一结果身份，防重复落凭证。 */
    fingerprint: string;
};

const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

/** 只接受本地 storageKey / 相对 /media 路径；签名 URL（http/https/data:）一律不落凭证。 */
function itemFrom(value: unknown): MediaRecoveryItem | null {
    const raw = record(value);
    const storageKey = String(raw.storageKey || "").trim();
    const url = String(raw.url || "").trim();
    const fromUrl = url.startsWith("/media/") ? decodeURIComponentSafe(url.slice("/media/".length).split("/")[0]) : "";
    const key = storageKey || fromUrl;
    if (!key || /^(https?:|data:)/i.test(key)) return null;
    return {
        storageKey: key,
        mimeType: String(raw.mimeType || "application/octet-stream"),
        ...(raw.name ? { name: String(raw.name) } : {}),
        ...(Number(raw.bytes || raw.size) > 0 ? { size: Number(raw.bytes || raw.size) } : {}),
    };
}

function decodeURIComponentSafe(value: string): string {
    try { return decodeURIComponent(value); } catch { return value; }
}

/** 从 task.result.media 提取可恢复凭证；没有本地归档身份时返回 null（绝不编造）。 */
export function buildMediaCheckpoint(result: unknown, stage: string, now = Date.now()): MediaRecoveryCheckpoint | null {
    const media = Array.isArray(record(result).media) ? (result as any).media as unknown[] : [];
    const items = media.map(itemFrom).filter((item): item is MediaRecoveryItem => Boolean(item));
    if (!items.length) return null;
    const fingerprint = crypto.createHash("sha256")
        .update(items.map(item => `${item.storageKey}\0${item.mimeType}`).join("\n"))
        .digest("hex").slice(0, 24);
    return { version: 1, startedAt: now, attempts: 0, manualAttempts: 0, lastManualAt: 0, items, stage, fingerprint };
}

export function readCheckpoint(params: unknown): MediaRecoveryCheckpoint | null {
    const raw = record(record(params).mediaRecovery);
    if (raw.version !== 1 || !Array.isArray(raw.items) || !raw.items.length || !Number.isFinite(Number(raw.startedAt))) return null;
    const items = raw.items.map(itemFrom).filter((item): item is MediaRecoveryItem => Boolean(item));
    if (!items.length) return null;
    return {
        version: 1, startedAt: Number(raw.startedAt), attempts: Math.max(0, Number(raw.attempts) || 0),
        manualAttempts: Math.max(0, Number(raw.manualAttempts) || 0), lastManualAt: Number(raw.lastManualAt) || 0,
        items, stage: String(raw.stage || "archive"), fingerprint: String(raw.fingerprint || ""),
    };
}

/** 自动恢复是否仍可重试：失败态 + 未用尽 4 档预算 + 20 分钟窗口内。 */
export function canAutoRecover(checkpoint: MediaRecoveryCheckpoint | null, status: string, now = Date.now()): boolean {
    if (!checkpoint || status !== "failed") return false;
    return checkpoint.attempts < MEDIA_RECOVERY_DELAYS_MS.length && now - checkpoint.startedAt < MEDIA_RECOVERY_WINDOW_MS;
}

/** 用户手动「重试保存」是否允许：次数上限 + 冷却。 */
export function canManualRecover(checkpoint: MediaRecoveryCheckpoint | null, status: string, now = Date.now()): boolean {
    if (!checkpoint || status !== "failed") return false;
    return checkpoint.manualAttempts < MEDIA_RECOVERY_MANUAL_MAX && now - checkpoint.lastManualAt >= MEDIA_RECOVERY_MANUAL_COOLDOWN_MS;
}

export function nextRecoveryDelay(attempts: number): number {
    const i = Math.max(0, Math.min(attempts, MEDIA_RECOVERY_DELAYS_MS.length - 1));
    const jitter = crypto.randomInt(0, 5000);
    return MEDIA_RECOVERY_DELAYS_MS[i] + jitter;
}

export function markAutoAttempt(checkpoint: MediaRecoveryCheckpoint): MediaRecoveryCheckpoint {
    return { ...checkpoint, attempts: checkpoint.attempts + 1 };
}

export function markManualAttempt(checkpoint: MediaRecoveryCheckpoint, now = Date.now()): MediaRecoveryCheckpoint {
    return { ...checkpoint, manualAttempts: checkpoint.manualAttempts + 1, lastManualAt: now,
        // 手动重试视为用尽自动预算：避免自动+手动叠加超次（影策 ManualAttempts 时把 Attempts 置满）。
        attempts: MEDIA_RECOVERY_DELAYS_MS.length };
}

/** 对外任务读模型：strip 掉 checkpoint 中的私有字段，只保留安全可展示摘要。 */
export function publicRecoverySummary(params: unknown, status: string) {
    const checkpoint = readCheckpoint(params);
    if (!checkpoint) return null;
    return {
        canRecoverMedia: status === "failed" && (canAutoRecover(checkpoint, status) || canManualRecover(checkpoint, status)),
        stage: checkpoint.stage,
        items: checkpoint.items.length,
    };
}

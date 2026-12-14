import type { JobRow, PipelineStore } from "../pipeline-store.js";
import { DEFAULT_STAGE_STALL_MS, STAGE_STALL_MS, MAX_ATTEMPTS, MAX_ATTEMPTS_HARD } from "./stages.js";

/**
 * C6 依赖未就绪类错误码：这些不是作业本身失败，而是上游（本体参考图/素材/前置产物）还没就绪。
 * 对齐影策「本体未 ready 不排队」：这类失败不消耗 attempt，只延长退避等下一轮，避免 busy-loop。
 */
const DEPENDENCY_NOT_READY_CODES = [
    "RENDER_NO_VIDEO",          // 成片作业：画布还没有分镜视频
    "RENDER_SEGMENTS_NOT_READY",// 成片作业：还有段没出片或产物已过期，不合成半成品
    "EPISODE_CANVAS_MISSING",   // 提示词/视频：分集还没有画布
    "H3_NODE_MISSING",          // 视频：还没拆镜编译
    "PROMPTS_NO_SEGMENTS",      // 提示词：制作稿还没有段
    "ASSETS_NO_SYNOPSIS",       // 资产：分集还没有剧本
    "SEGMENT_PROMPT_EMPTY",     // 段视频：本段提示词还没写好，等 prompts 阶段
    "SEGMENT_UNKNOWN_REFERENCES", // 段视频：还有无效参考绑定，等资产/提示词阶段修正
] as const;
const DEPENDENCY_RETRY_MS = 30_000;
/**
 * 资源占用类错误：视频/图片作业撞到「同一 clip 正被别的任务占用」。
 * 这类不是作业本身失败——重排无意义（占用任务还在跑/卡住），只会秒失败再重排形成死循环
 * （实测 EP1 video attempt 1→4，每次启动即 HTTP 400「H3 Clip 正被任务…占用」）。
 * 命中即熔断：顶到硬上限终态，等占用任务结束或人工介入，不再 requeue/retryFailed 捞起。
 */
const RESOURCE_BUSY_PATTERN = /H3 Clip 正被任务|H3_CLIP_OCCUPIED|正被任务 .* 占用|Clip.*占用.*请先完成|resource.*busy|HERMES_POOL_BUSY/i;
/** 旧执行令牌被显式重置时留下的可恢复错误码（暂停本身不再用它中断作业）。 */
export const PAUSED_BY_USER = "paused_by_user";

/**
 * 阶段卡死判定的唯一裁决点：超时到点先问引擎侧的任务状态，而不是由流水线自己判死。
 *
 * - 任务仍 queued/running/claimed → 引擎没判失败，延长一档（上限 maxExtensions 档）；
 * - 任务已终态 / 任务 id 丢了 → 作业却还挂着，是真卡住，立即失败；
 * - 延长次数用完仍无终态 → 失败（兜底，避免无限占用池槽位）。
 */
export function stallWatchdogDecision(input: {
    taskState: string;
    deadlineMs: number;
    stallMs: number;
    maxExtensions?: number;
}): { action: "extend" | "fail"; reason: string } {
    const alive = ["queued", "running", "claimed"].includes(input.taskState);
    const maxExtensions = input.maxExtensions ?? 3;
    if (alive) {
        const used = Math.round(input.deadlineMs / Math.max(1, input.stallMs)) - 1;
        if (used < maxExtensions) return { action: "extend", reason: `任务仍在 ${input.taskState}` };
        return { action: "fail", reason: `任务仍是 ${input.taskState}，但已延长 ${used} 档（约 ${Math.round(input.deadlineMs / 60_000)} 分钟）仍无终态` };
    }
    if (!input.taskState) {
        return { action: "fail", reason: `超过 ${Math.round(input.deadlineMs / 60_000)} 分钟没有终态，且作业没有可核对的 canvas 任务` };
    }
    return { action: "fail", reason: `任务已是 ${input.taskState}，作业却仍未收尾；按卡住处理，可重试` };
}

export function backoffMs(attempt: number) {
    if (attempt <= 1) return 5_000;
    if (attempt === 2) return 30_000;
    return 2 * 60 * 1000;
}

type Outcome =
    | { action: "done"; result: Record<string, unknown> }
    | { action: "deleted" | "exhausted" }
    | { action: "reset" | "circuit"; message: string }
    | { action: "dependency" | "failed"; message: string; delay?: number };

export function classifyFailure(message: string, attempt: number): Outcome {
    if (message === PAUSED_BY_USER) return { action: "reset", message };
    if ((DEPENDENCY_NOT_READY_CODES as readonly string[]).includes(message.split(":")[0].trim())) {
        return { action: "dependency", message, delay: DEPENDENCY_RETRY_MS };
    }
    if (RESOURCE_BUSY_PATTERN.test(message)) return { action: "circuit", message };
    return { action: "failed", message, delay: attempt < MAX_ATTEMPTS ? backoffMs(attempt) : undefined };
}

interface ClaimPorts {
    store: Pick<PipelineStore, "liveEpisodeIdsOrNull" | "cancelById" | "log" | "job" | "jobPayload" | "taskStatus"
        | "succeed" | "fail" | "markPaused" | "deferDependency" | "failCircuit" | "setRetryAfter"
        | "requeue" | "commitCurrentJob">;
    execute(): Promise<Record<string, unknown>>;
    ownsClaim(): boolean;
    afterCommit(retryAt?: number): void;
}

type Store = ClaimPorts["store"];

async function withWatchdog(job: JobRow, ports: ClaimPorts) {
    const { store } = ports;
    const stallMs = STAGE_STALL_MS[job.stage] || DEFAULT_STAGE_STALL_MS;
    let deadline = stallMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
        const check = () => {
            try {
                const taskId = ports.ownsClaim() ? String(store.job(job.id)?.task_id || "") : "";
                const taskState = taskId ? String(store.taskStatus(taskId) || "") : "";
                const decision = stallWatchdogDecision({ taskState, deadlineMs: deadline, stallMs });
                if (decision.action === "fail") {
                    reject(new Error(`JOB_STALLED: ${job.stage}/${job.kind} ${decision.reason}`));
                    return;
                }
                deadline += stallMs;
                store.log(job.drama_id,
                    `${job.stage}/${job.kind} 已等待 ${Math.round(deadline / 60_000)} 分钟：任务 ${taskId.slice(0, 8)} 仍是 ${taskState}，引擎未判失败，继续等`,
                    "info", job.episode_id, job.id);
                timer = setTimeout(check, stallMs);
                timer.unref?.();
            } catch (error) { reject(error); }
        };
        timer = setTimeout(check, stallMs);
        timer.unref?.();
    });
    try { return await Promise.race([ports.execute(), stalled]); }
    finally { if (timer) clearTimeout(timer); }
}

function persistOutcome(store: Store, job: JobRow, outcome: Outcome, retryAt?: number) {
    const label = `${job.stage}/${job.kind} (${job.id})`;
    const log = (message: string, level: "info" | "warn" | "error") =>
        store.log(job.drama_id, message, level, job.episode_id, job.id);
    switch (outcome.action) {
        case "done":
            store.succeed(job.id, outcome.result);
            log(`完成 ${label}`, "info");
            break;
        case "deleted":
            store.cancelById(job.id);
            log(`取消已删除分集的作业 ${label}：分集已不存在`, "warn");
            break;
        case "exhausted":
            store.fail(job.id, `ATTEMPT_LIMIT_EXCEEDED: ${job.stage}/${job.kind} attempt=${job.attempt} 超过硬上限 ${MAX_ATTEMPTS_HARD}`);
            log(`作业超过硬上限，强制终态 ${label} attempt=${job.attempt}`, "error");
            break;
        case "reset":
            store.markPaused(job.id, PAUSED_BY_USER);
            log(`旧执行被重置：${label} 退回排队`, "warn");
            break;
        case "dependency":
            store.deferDependency(job.id);
            log(`等待上游依赖就绪 ${label}：${outcome.message}`, "warn");
            break;
        case "circuit":
            store.failCircuit(job.id, `RESOURCE_BUSY_CIRCUIT: ${outcome.message}`, MAX_ATTEMPTS_HARD);
            log(`资源占用熔断 ${label}：${outcome.message}；已停整集，等占用任务结束或人工介入`, "error");
            break;
        case "failed":
            store.fail(job.id, outcome.message);
            log(`失败 ${label}：${outcome.message}`, "error");
            if (retryAt !== undefined) store.requeue(job.id);
            break;
    }
    if (retryAt !== undefined) store.setRetryAfter(job.id, retryAt);
}

/** A pause leaves running work intact. Only the execution that still owns this claim may finalize it. */
export async function executeClaim(job: JobRow, ports: ClaimPorts) {
    const { store } = ports;
    const live = store.liveEpisodeIdsOrNull(job.drama_id);
    let outcome: Outcome;
    if (job.episode_id && live?.size && !live.has(job.episode_id)) outcome = { action: "deleted" };
    else if (job.attempt > MAX_ATTEMPTS_HARD) outcome = { action: "exhausted" };
    else {
        store.log(job.drama_id, `开始 ${job.stage}/${job.kind} (${job.id}) attempt=${job.attempt}`, "info", job.episode_id, job.id);
        try {
            outcome = { action: "done", result: (await withWatchdog(job, ports)) || {} };
        } catch (error) {
            outcome = classifyFailure(error instanceof Error ? error.message : String(error), job.attempt);
        }
    }
    // 执行中 markRunning 可更新 task_id 与恢复凭证，所以先识别同一次领取，再用当前行做 CAS。
    const current = store.job(job.id);
    if (!ports.ownsClaim() || !current || current.status !== "running" || current.attempt !== job.attempt
        || current.started_at !== job.started_at || current.drama_id !== job.drama_id
        || current.episode_id !== job.episode_id || current.kind !== job.kind
        || store.jobPayload(current).directWrite) {
        store.log(job.drama_id, `忽略已重置作业的迟到结果 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
        return;
    }
    const retryAt = "delay" in outcome && outcome.delay !== undefined ? Date.now() + outcome.delay : undefined;
    if (store.commitCurrentJob(current, () => {
        persistOutcome(store, job, outcome, retryAt);
        return true;
    })) ports.afterCommit(retryAt);
}

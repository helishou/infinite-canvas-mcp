import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";
import { BackendApiError, cancelBackendTask, fetchBackendTask, startCanvasGeneration } from "../backend-api";
import { abortCanvasBrowserTask, kickCanvasBrowserTask } from "./canvas-browser-task";

/** Browser channels need a worker after the Backend has accepted the task. */
export async function startBrowserAwareCanvasGeneration(input: CanvasGenerationCommand) {
    const started = await startCanvasGeneration(input);
    if (started.executor.startsWith("browser-") || started.task?.kind === "canvas-browser-script") kickCanvasBrowserTask(started.taskId);
    return started;
}

/** 所有 Backend 托管生成共用：一次提交，结果只读任务终态，画布变化由 realtime ops 到达。 */
export async function observeCanvasGenerationTask(input: CanvasGenerationCommand, signal: AbortSignal, label: string, pollMs = 1000) {
    signal.throwIfAborted();
    // POST 不随观察取消中断：先拿稳定 taskId，再向 Backend 发取消，避免请求已落地但页面丢失任务身份。
    const started = await startBrowserAwareCanvasGeneration(input);
    if (signal.aborted) {
        abortCanvasBrowserTask(started.taskId);
        await cancelBackendTask(started.taskId);
        signal.throwIfAborted();
    }
    let cancellation: Promise<unknown> | undefined;
    const cancel = () => {
        abortCanvasBrowserTask(started.taskId);
        // Keep the local request alive until Backend confirms cancellation. Otherwise
        // the UI can submit again while the original task still occupies its target.
        // 终态取消（409 TASK_TERMINAL）不是取消失败：任务已 succeeded/failed/cancelled，
        // 转为查询终态，让主循环按 succeeded 返回结果、failed/cancelled 抛错收敛，
        // 而非把 409 抛给上层导致 finally 误判为取消且节点残留生成中。
        cancellation = cancelBackendTask(started.taskId).catch(async (error) => {
            if (!(error instanceof BackendApiError) || error.details.code !== "TASK_TERMINAL") throw error;
            const { task } = await fetchBackendTask(started.taskId);
            if (!task || !["succeeded", "failed", "cancelled"].includes(task.status)) throw error;
            return { ok: true, task };
        });
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        for (;;) {
            const { task } = await fetchBackendTask(started.taskId, signal);
            if (!task) throw new Error(`画布${label}任务查询没有返回任务`);
            if (task.status === "succeeded" || task.status === "awaiting_confirmation") return task;
            if (task.status === "failed" || task.status === "cancelled") throw new Error(task.error || `画布${label}任务${task.status}`);
            await wait(pollMs, signal, started.taskId);
        }
    } catch (error) {
        // abort 已发出终态取消且任务已 succeeded 时，轮询/等待会以 AbortError 中断；
        // 此时以取消查询到的终态为准收敛（succeeded 返回结果），而不是把中止信号误报为失败。
        if (signal.aborted && cancellation) {
            const resolved = await cancellation.catch(() => null) as { task?: { status: string; error?: string | null } } | null;
            const terminalTask = resolved?.task;
            if (terminalTask?.status === "succeeded" || terminalTask?.status === "awaiting_confirmation") return terminalTask as never;
            if (terminalTask?.status === "failed" || terminalTask?.status === "cancelled") throw new Error(terminalTask.error || `画布${label}任务${terminalTask.status}`);
        }
        throw error;
    } finally {
        signal.removeEventListener("abort", cancel);
        if (cancellation) await cancellation;
    }
}

/**
 * 等一个轮询间隔；期间如果 SSE 推来同一个任务的事件就立刻醒来。
 * 轮询保留为兜底（SSE 断流时仍然能收敛），但正常路径不再白等 1s。
 */
function wait(ms: number, signal: AbortSignal, taskId?: string) {
    return new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(done, ms);
        const onEvent = (event: Event) => {
            const detail = (event as CustomEvent<{ type?: string; entityId?: string }>).detail;
            if (!detail || !taskId || detail.entityId !== taskId) return;
            if (detail.type && !detail.type.startsWith("task.")) return;
            done();
        };
        const abort = () => { window.clearTimeout(timer); signal.removeEventListener("abort", abort); window.removeEventListener("backend-event", onEvent); reject(signal.reason || new DOMException("Aborted", "AbortError")); };
        function done() { window.clearTimeout(timer); signal.removeEventListener("abort", abort); window.removeEventListener("backend-event", onEvent); resolve(); }
        signal.addEventListener("abort", abort, { once: true });
        if (taskId) window.addEventListener("backend-event", onEvent);
        if (signal.aborted) abort();
    });
}

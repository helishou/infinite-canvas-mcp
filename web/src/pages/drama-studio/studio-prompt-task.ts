import { BackendApiError, fetchBackendTaskReceipt, fetchBackendTaskStatus, type BackendRuntimeTask } from "@/services/backend-api";

type TaskStatus = Pick<BackendRuntimeTask, "id" | "status">;
type Writeback = NonNullable<BackendRuntimeTask["result"]>["studioPromptWriteback"];
const systemClock = {
    now: () => Date.now(),
    wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
};

function requireExactTask<T extends TaskStatus>(task: T | undefined, id: string): T {
    if (!task) throw new Error("撰写任务不存在");
    if (task.id !== id) throw new Error("撰写任务回执与提交的任务编号不符");
    return task;
}

/** Only a persisted terminal receipt can supply the model text and its writeback outcome. */
export async function waitForStudioPromptTask(
    taskId: string,
    deadline: number,
    clock = systemClock,
): Promise<{ text: string; writeback?: Writeback }> {
    let lastReadError: unknown;
    let phase: "status" | "terminal-receipt" | "legacy-receipts" = "status";
    for (;;) {
        try {
            if (phase === "status") {
                try {
                    const { task } = await fetchBackendTaskStatus(taskId);
                    const status = requireExactTask(task, taskId).status;
                    if (status === "succeeded" || status === "failed" || status === "cancelled") phase = "terminal-receipt";
                } catch (error) {
                    // Older Backend may lack the status route. A missing task is definitive.
                    if (!(error instanceof BackendApiError) || error.status !== 404 || error.details.code === "TASK_NOT_FOUND") throw error;
                    phase = "legacy-receipts";
                }
            }
            if (phase !== "status") {
                const { task } = await fetchBackendTaskReceipt(taskId);
                const receipt = requireExactTask(task, taskId);
                if (receipt.status === "succeeded") {
                    const texts = Array.isArray(receipt.result?.texts) ? receipt.result.texts : [];
                    return {
                        text: texts.map(item => typeof item === "string" ? item : String(item?.content || "")).join("\n").trim(),
                        writeback: receipt.result?.studioPromptWriteback,
                    };
                }
                if (receipt.status === "failed" || receipt.status === "cancelled") {
                    throw new Error(receipt.error || (receipt.status === "cancelled" ? "撰写任务已取消" : "撰写失败"));
                }
                if (phase === "terminal-receipt") phase = "status";
            }
            lastReadError = undefined;
        } catch (error) {
            if (!(error instanceof BackendApiError) || ![0, 502, 503, 504].includes(error.status)) throw error;
            lastReadError = error;
        }
        const remaining = deadline - clock.now();
        if (remaining <= 0) {
            throw new Error(lastReadError
                ? "暂时无法确认撰写结果；请先查看原任务，避免重复提交"
                : "等待撰写结果超时；请先查看原任务，避免重复提交", { cause: lastReadError });
        }
        await clock.wait(Math.min(1500, remaining));
    }
}

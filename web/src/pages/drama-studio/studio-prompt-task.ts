import type { BackendRuntimeTask } from "@/services/backend-api";

type TaskRead = (taskId: string) => Promise<{ task?: Pick<BackendRuntimeTask, "status" | "result" | "error"> }>;

const systemClock = {
    now: () => Date.now(),
    wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
};

/** Once accepted, a failed read cannot decide the outcome of the text task. */
export async function waitForStudioPromptTask(
    read: TaskRead,
    taskId: string,
    deadline: number,
    clock = systemClock,
    onResult?: (result: BackendRuntimeTask["result"]) => void,
): Promise<string> {
    let lastReadError: unknown;
    for (;;) {
        const response = await read(taskId).catch((error: unknown) => {
            // The request client uses status 0 for fetch failures; honor definitive HTTP errors.
            const status = (error as { status?: unknown } | null)?.status;
            if (status !== 0 && status !== 502 && status !== 503 && status !== 504) throw error;
            lastReadError = error;
            return undefined;
        });
        if (response) {
            lastReadError = undefined;
            const task = response.task;
            if (!task) throw new Error("撰写任务不存在");
            if (task.status === "succeeded") {
                onResult?.(task.result);
                return (Array.isArray(task.result?.texts) ? task.result.texts : [])
                    .map(item => typeof item === "string" ? item : String(item?.content || ""))
                    .join("\n").trim();
            }
            if (task.status === "failed" || task.status === "cancelled") {
                throw new Error(task.error || (task.status === "cancelled" ? "撰写任务已取消" : "撰写失败"));
            }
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

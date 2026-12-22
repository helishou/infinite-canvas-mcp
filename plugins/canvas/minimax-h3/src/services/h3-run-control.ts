type TaskState = { status: string };
type StopReceipt = TaskState & { id: string };

const terminal = new Set(["succeeded", "failed", "cancelled"]);

/** Only a local Backend receipt can unlock a retry. Never query the generation engine here. */
export async function cancelActiveH3Task(
    taskId: string,
    read: (taskId: string) => Promise<TaskState>,
    cancel: (taskId: string) => Promise<StopReceipt>,
) {
    let failure: unknown;
    let receipt: StopReceipt | undefined;
    try {
        receipt = await cancel(taskId);
    } catch (error) {
        // A changed binding rejects this exact user intent even if the old task subsequently ends.
        if ((error as { details?: { code?: string } })?.details?.code === "TASK_BINDING_CHANGED") throw error;
        failure = error;
    }
    if (receipt) {
        if (receipt.id !== taskId) throw new Error("停止回执不属于当前 H3 任务");
        if (receipt.status === "cancelled") return true;
        if (receipt.status === "binding_released") return "binding_released";
        if (terminal.has(receipt.status)) return false;
    }
    // Older backends can acknowledge stop-after-current with 200 while the parent is still running.
    let latest: TaskState;
    try { latest = await read(taskId); }
    catch (error) { throw failure ?? error; }
    if (terminal.has(latest.status)) return false;
    if (latest.status === "awaiting_confirmation") throw new Error("当前任务待确认，请先确认、保留一采或放弃任务");
    throw failure ?? new Error(`Backend 尚未停止当前 H3 任务（${latest.status}），未重复提交`);
}

export async function resetAndRunH3Task(
    taskId: string,
    read: (taskId: string) => Promise<TaskState>,
    cancel: (taskId: string) => Promise<StopReceipt>,
    restart: () => void | Promise<void>,
) {
    await cancelActiveH3Task(taskId, read, cancel);
    await restart();
}

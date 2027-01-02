import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 预算口径（影策 Charged+Held 的本地等价）：只认 generation_logs.params_json.costMicrocredits 真值，
 * 且排除本轮流水线自己派生的 taskId（避免把 pipeline 花费重复计成画布花费）。没有成本记录的日志按 0，不猜。
 */
export function sumExternalSpend(logs: readonly Record<string, any>[], pipelineTaskIds: ReadonlySet<string>): number {
    let total = 0;
    for (const log of logs) {
        const taskId = String(log?.runtimeTaskId || log?.runtime_task_id || "");
        if (taskId && pipelineTaskIds.has(taskId)) continue;
        const cost = Number(log?.params?.costMicrocredits ?? log?.costMicrocredits ?? 0);
        if (Number.isFinite(cost) && cost > 0) total += cost;
    }
    return Math.round(total * 1000) / 1000;
}

/**
 * 影策 Held（未结算订单冻结额）的本地等价：画布侧仍 running 的任务按步骤估算单价冻结，
 * 排除本流水线自己的 task（它们由 pipeline 自己的 held 预留记账），避免重复占额。
 */
export function sumExternalHeld(tasks: readonly Record<string, any>[], pipelineTaskIds: ReadonlySet<string>): number {
    let total = 0;
    for (const task of tasks) {
        const id = String(task?.id || "");
        if (!id || pipelineTaskIds.has(id)) continue;
        const status = String(task?.status || "");
        if (status !== "running" && status !== "queued") continue;
        const kind = String(task?.kind || "");
        const cost = kind.includes("video") ? DEFAULT_STEP_COST_MICROCREDITS.video
            : kind.includes("image") ? DEFAULT_STEP_COST_MICROCREDITS.image
                : kind.includes("text") || kind.includes("canvas") ? DEFAULT_STEP_COST_MICROCREDITS.text : 0;
        if (cost > 0) total += cost;
    }
    return Math.round(total * 1000) / 1000;
}

// ── 预算上限（budgetMicrocredits）────────────────────────────────────────

/**
 * 生成步骤缺省单价（微积分）。本仓没有模型计价/用量回传接口：影策的
 * unitPriceMicrocredits 只存在于外部渠道配置，画布 generation task 也不回传 usage。
 * 因此在关键生成步骤后按此表做保守估算累计；task 真带 usage 时以真值为准（见下）。
 */
export const DEFAULT_STEP_COST_MICROCREDITS: Record<"text" | "image" | "video", number> = {
    text: 150,
    image: 1000,
    video: 5000,
};

/** 从生成任务回包提取真实花费（微积分）；没有可信字段时回退估算值。 */
export function taskCostMicrocredits(task: Record<string, any> | undefined, fallbackMicrocredits: number): number {
    const candidates: unknown[] = [
        task?.usage?.costMicrocredits, task?.usage?.microcredits,
        task?.usageResponse?.costMicrocredits, task?.usageResponse?.microcredits,
        task?.result?.usage?.costMicrocredits, task?.result?.usage?.microcredits,
        task?.result?.usageResponse?.costMicrocredits,
    ];
    for (const value of candidates) {
        if (value === undefined || value === null || value === "") continue;
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    return fallbackMicrocredits;
}

/** 累计花费是否达到预算上限（0/未设/非法值=不限）。 */
export function budgetReached(spentMicrocredits: number, limitMicrocredits: number | undefined): boolean {
    const limit = Number(limitMicrocredits ?? 0);
    const spent = Number(spentMicrocredits ?? 0);
    return Number.isFinite(limit) && limit > 0 && Number.isFinite(spent) && spent >= limit;
}

type CostKind = keyof typeof DEFAULT_STEP_COST_MICROCREDITS;
export type BudgetState = { spent: number; held: number; externalSpent?: number; externalHeld?: number; exceeded: boolean };

export function budgetTotals(state?: BudgetState) {
    return {
        spent: Math.round(((state?.spent ?? 0) + (state?.externalSpent ?? 0)) * 1000) / 1000,
        held: Math.round(((state?.held ?? 0) + (state?.externalHeld ?? 0)) * 1000) / 1000,
    };
}
export type BudgetHold = { dramaId: string; kind: CostKind; release(): void };

/**
 * 一个预留只属于一次领取。一个作业可以触发多次收费（例如整集多段），也可能完全不收费。
 * 首次同类收费或执行结束时只释放一次，不能抵掉并发作业的预留或重新 start 后的新账本。
 * 计费调用嵌套在文本、图片、视频的多条异步链中，按执行上下文隔离，不以可复用的 jobId 寻址。
 */
export class BudgetReservations {
    private readonly current = new AsyncLocalStorage<BudgetHold | undefined>();

    reserve(dramaId: string, state: BudgetState, kind: CostKind, limit: number): BudgetHold | false {
        const estimate = DEFAULT_STEP_COST_MICROCREDITS[kind];
        const { spent, held } = budgetTotals(state);
        if (spent + held + estimate > limit) return false;
        state.held += estimate;
        let released = false;
        return {
            dramaId, kind,
            release() {
                if (released) return;
                released = true;
                state.held = Math.max(0, Math.round((state.held - estimate) * 1000) / 1000);
            },
        };
    }

    run<T>(hold: BudgetHold | undefined, execute: () => Promise<T>) {
        return this.current.run(hold, execute);
    }

    settle(dramaId: string, kind: CostKind) {
        const hold = this.current.getStore();
        if (hold?.dramaId === dramaId && hold.kind === kind) hold.release();
    }
}

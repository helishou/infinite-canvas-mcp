/**
 * 批量「生成视频」的收口判定。
 *
 * 提交走 `skipCompleted` 是安全默认（不白白重拍几十段），但用户点「生成视频」的本意就是要出片：
 * 当后端把整批都判成「已有最新成片」而计划为 0 时，前端必须立刻给出强制重拍入口，
 * 而不是让用户自己去单段菜单里找开关。这里把判定抽成纯函数，供面板与单测共用同一份口径。
 */

export type BatchForcePrompt = {
    /** 已有成片、本次被跳过的段数。 */
    skipped: number;
    title: string;
    content: string;
    okText: string;
};

/**
 * 只有「确实提交成功（ok>0）但一条计划都没排上」才需要弹强制重拍确认；
 * 计划>0 说明有段真在跑，不打扰；ok=0 是失败路径，由调用方的错误提示处理。
 */
export function batchForcePrompt(input: { ok: number; plannedClips: number }): BatchForcePrompt | null {
    const ok = Math.max(0, Math.trunc(input.ok));
    const planned = Math.max(0, Math.trunc(input.plannedClips));
    if (!ok || planned > 0) return null;
    return {
        skipped: ok,
        title: `这 ${ok} 段的成片参数都一致，本次没有排队生成`,
        content: "强制重拍会重新生成这些段并消耗额度。新结果成功后才会更新当前成片，历史结果与生成日志保留。",
        okText: "强制重拍",
    };
}

/** 强制重拍提交回来的收口文案；planned=0 说明这些段没有可执行计划（多为没同步到画布 H3 节点）。 */
export function forcedBatchResult(input: { plannedClips: number; failures: number; notScheduled?: number }): { tone: "success" | "warning"; text: string } {
    const planned = Math.max(0, Math.trunc(input.plannedClips));
    const failures = Math.max(0, Math.trunc(input.failures));
    if (planned > 0) {
        const notScheduled = Math.max(0, Math.trunc(input.notScheduled ?? 0));
        const details = [failures ? `${failures} 段提交失败` : "", notScheduled ? `${notScheduled} 段未排入本次生成` : ""].filter(Boolean);
        return { tone: details.length ? "warning" : "success", text: `已提交 ${planned} 段强制重拍${details.length ? `（${details.join("，")}）` : ""}` };
    }
    if (failures > 0) return { tone: "warning", text: `强制重拍提交失败：${failures} 段未进入执行` };
    return { tone: "warning", text: "强制重拍没有产生可执行计划，请确认这些段已同步到画布 H3 节点" };
}

/** Explicit re-shoots must neither skip completed clips nor reuse an archived output. */
export function batchGenerationFlags(force: boolean) {
    return force ? { skipCompleted: false, forceRegenerate: true } : { skipCompleted: true };
}

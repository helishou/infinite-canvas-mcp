/**
 * 制作台「生成前体检」展示层的纯函数（只做状态映射与文案，不碰 React/后端）。
 * 真值来自后端 POST /drama/episodes/:id/prerun 的逐段 status / issues。
 */
export type PrerunTone = "ok" | "warning" | "error";

export const PRERUN_TONE_LABEL: Record<PrerunTone, string> = {
    ok: "通过",
    warning: "提醒",
    error: "失败",
};

/** 后端异常状态一律按失败显示，不把未知状态伪装成通过。 */
export function prerunTone(status: unknown): PrerunTone {
    return status === "ok" || status === "warning" || status === "error" ? status : "error";
}

/** 逐段卡片的颜色类名：绿/黄/红，供制作台分镜 tab 直接套用。 */
export const PRERUN_TONE_CLASS: Record<PrerunTone, string> = {
    ok: "border-emerald-500/40 bg-emerald-500/5 text-emerald-600 dark:text-emerald-300",
    warning: "border-amber-500/40 bg-amber-500/5 text-amber-600 dark:text-amber-300",
    error: "border-red-500/40 bg-red-500/5 text-red-600 dark:text-red-300",
};

/** 汇总横幅的口径：失败最优先，其次警告，全部通过才提示可生成。 */
export function prerunBanner(failed: number, warnings: number, total: number): { tone: PrerunTone; text: string } {
    if (failed > 0) return { tone: "error", text: `体检发现 ${failed} 个失败项（共 ${total} 段），请先修正再生成` };
    if (warnings > 0) return { tone: "warning", text: `体检通过，${warnings} 段有提醒（共 ${total} 段），可生成但建议先核对` };
    return { tone: "ok", text: `体检通过，${total} 段待生成内容就绪` };
}

export type PrerunFailureSummaryItem = {
    index: number;
    segmentId?: string;
    targetId?: string;
    clipId?: string;
    title?: string;
    referenceCount?: number;
    issues?: string[];
};

/** 一条失败项的定位标签：`第 N 段「标题」`，没有标题时只报段号；绝不编造集号。 */
export function prerunItemLabel(item: PrerunFailureSummaryItem): string {
    const title = String(item.title || "").trim();
    return title ? `第 ${item.index + 1} 段「${title}」` : `第 ${item.index + 1} 段`;
}

/** 体检被拦时顶部提示必须带集段定位：列出全部失败段（标题+绑定的参考图数），
 *  使「卡在第几集第几段」一眼可见；epLabel 由调用方按当前集传入（如「第4集」）。 */
export function prerunBlockedMessage(epLabel: string, items: PrerunFailureSummaryItem[]): string {
    const failures = items.filter(item => item.issues?.length);
    const list = failures.length ? failures : items;
    const parts = list.map(item => {
        const refs = typeof item.referenceCount === "number" && item.referenceCount > 0 ? `，已绑定 ${item.referenceCount} 张参考图` : "";
        const issue = item.issues?.[0] ? `：${item.issues[0]}` : "";
        return `${prerunItemLabel(item)}${refs}${issue}`;
    });
    const where = epLabel ? `${epLabel} ` : "";
    return `体检未通过，已阻止生成。失败 ${list.length} 段 —— ${where}${parts.join("；") || "请打开下方逐段结果查看"}`;
}

/** 制作台段卡定位键：优先制作稿目标 id（段卡 id 即 target），其次画布 Clip id，最后体检 segmentId。 */
export function prerunCardId(item: PrerunFailureSummaryItem): string {
    return String(item.targetId || item.clipId || item.segmentId || "").trim();
}

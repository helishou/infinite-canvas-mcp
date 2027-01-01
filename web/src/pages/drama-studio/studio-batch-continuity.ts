import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

export type BatchContinuityMode = "" | "tail-frame" | "video-continuation" | "off" | "motion-context";
export type BatchContinuityBoundary = { from: string; to: string; enabled: boolean; alternate?: string };

/** 所选段的承接方式一致时才显示具体档位，否则显示“各段已保存”。 */
export function batchContinuityMode(cards: Iterable<{ tailBoundary?: BatchContinuityBoundary | null }>): BatchContinuityMode {
    const modes = new Set<BatchContinuityMode>();
    for (const card of cards) {
        const boundary = card.tailBoundary;
        if (!boundary) continue;
        if (boundary.alternate === "视频续写") modes.add("video-continuation");
        else if (boundary.alternate === "潜空间续写") modes.add("motion-context");
        else modes.add(boundary.enabled ? "tail-frame" : "off");
    }
    return modes.size === 1 ? [...modes][0] : "";
}

export function batchContinuityLabel(mode: BatchContinuityMode): string {
    return ({
        "": "承接：各段已保存",
        "tail-frame": "承接：尾帧参考",
        "video-continuation": "承接：视频接续",
        "off": "承接：关闭接续",
        "motion-context": "承接：潜空间续写",
    } as Record<BatchContinuityMode, string>)[mode] || "承接：各段已保存";
}

/** 把所选段的上一段边界统一设为一种承接方式；同一来源边界只写一次，三选一互斥。 */
export function batchContinuityOps(boundaries: Iterable<BatchContinuityBoundary>, mode: Exclude<BatchContinuityMode, "">): ProductionOperation[] {
    const seen = new Set<string>();
    const ops: ProductionOperation[] = [];
    for (const boundary of boundaries) {
        const key = `${boundary.from}\0${boundary.to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        ops.push({
            type: "set_director_boundary",
            boundary: {
                from: boundary.from,
                to: boundary.to,
                tailFrame: mode === "tail-frame",
                motionContext: mode === "motion-context",
                videoContinuation: mode === "video-continuation",
                reason: "制作台批量设置尾帧参考 / 视频接续",
            },
        });
    }
    return ops;
}

import type { VideoPrerunItem, VideoPrerunReport } from "../../services/backend-api";
import type { SegmentCanvasTarget } from "./studio-segment-targets";

export type BatchPrerunTarget = SegmentCanvasTarget & { targetId: string };

export function batchPrerunTargetKey(target: SegmentCanvasTarget) {
    return JSON.stringify([target.nodeId, target.segmentId]);
}

export function sameBatchPrerunTargets(a: readonly BatchPrerunTarget[], b: readonly BatchPrerunTarget[]) {
    const identities = (targets: readonly BatchPrerunTarget[]) => targets.map(target =>
        JSON.stringify([target.targetId, target.nodeId, target.segmentId])).sort();
    return JSON.stringify(identities(a)) === JSON.stringify(identities(b));
}

function verifyExactBatchReport(episodeId: string, targets: readonly BatchPrerunTarget[], report: VideoPrerunReport) {
    const expected = new Map(targets.map(target => [batchPrerunTargetKey(target), target]));
    const seen = new Set<string>();
    const mismatch = () => new Error("后端未返回与所选段逐一匹配的体检结果，请刷新制作台或更新后端后重试");
    if (!report || report.episodeId !== episodeId || expected.size !== targets.length || report.total !== targets.length
        || !Array.isArray(report.items) || report.items.length !== targets.length || !Array.isArray(report.notes)
        || report.notes.some(note => typeof note !== "string") || typeof report.next !== "string") throw mismatch();
    for (const item of report.items) {
        if (!item || !["ok", "warning", "error"].includes(item.status) || !Number.isSafeInteger(item.index) || item.index < 0
            || (item.episodeId !== undefined && item.episodeId !== episodeId)
            || (item.clipId !== undefined && item.clipId !== item.segmentId)
            || (item.issues !== undefined && (!Array.isArray(item.issues) || item.issues.some(issue => typeof issue !== "string")))) throw mismatch();
        const key = batchPrerunTargetKey(item);
        const target = expected.get(key);
        if (!target || seen.has(key) || (item.targetId !== undefined && item.targetId !== target.targetId)) throw mismatch();
        seen.add(key);
    }
    const failed = report.items.filter(item => item.status === "error").length;
    const warnings = report.items.filter(item => item.status === "warning").length;
    if (report.failed !== failed || report.warnings !== warnings || report.ok !== (failed === 0)) throw mismatch();
}

/** Only the server can tell whether a tail/media dependency survives removal
 * of a failed predecessor. Recheck the exact shrinking subset until stable. */
export async function reviewStudioBatchPrerun(episodeId: string, targets: readonly BatchPrerunTarget[],
    preflight: (targets: SegmentCanvasTarget[]) => Promise<VideoPrerunReport>, assertCurrent: () => void) {
    const keys = new Set(targets.map(batchPrerunTargetKey));
    if (!targets.length || keys.size !== targets.length || new Set(targets.map(target => target.targetId)).size !== targets.length
        || targets.some(target => !target.nodeId || !target.segmentId || !target.targetId)) {
        throw new Error("所选段没有唯一的画布 Clip，请刷新制作台后重试");
    }
    const items = new Map<string, VideoPrerunItem>();
    let remaining = [...targets];
    let last: VideoPrerunReport | undefined;
    while (remaining.length) {
        assertCurrent();
        const report = await preflight(remaining.map(({ nodeId, segmentId }) => ({ nodeId, segmentId })));
        assertCurrent();
        verifyExactBatchReport(episodeId, remaining, report);
        last = report;
        const blocked = new Set<string>();
        for (const item of report.items) {
            const key = batchPrerunTargetKey(item);
            items.set(key, item);
            if (item.status === "error") blocked.add(key);
        }
        if (!blocked.size) break;
        remaining = remaining.filter(target => !blocked.has(batchPrerunTargetKey(target)));
    }
    // Preserve the full review for repair, including clips dropped on an earlier pass.
    const ordered = targets.map(target => ({ ...items.get(batchPrerunTargetKey(target))!, targetId: target.targetId }));
    const failures = ordered.filter(item => item.status === "error");
    const warnings = ordered.filter(item => item.status === "warning").length;
    const { planHash, ...lastReport } = last!;
    const report: VideoPrerunReport = {
        ...lastReport, ok: failures.length === 0, items: ordered, failed: failures.length, warnings,
        total: targets.length, summary: `体检：${failures.length} 失败 / ${warnings} 警告（共 ${targets.length} 段）`,
        next: failures.length ? "请按各段原因修正后重新体检" : last!.next,
    };
    return { report, eligible: remaining, failures,
        planHash: remaining.length && /^[a-f0-9]{64}$/.test(planHash || "") ? planHash : undefined };
}

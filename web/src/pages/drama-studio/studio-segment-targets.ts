/**
 * 段 → 画布 H3 Clip 目标解析：把所有段一次算出来。
 *
 * 批量生成时逐段调用 `resolveSegmentCanvasTargetForPanel` 会为每段各拉一次整张画布
 * （本集 99 节点 / 500KB+）和一份制作稿，23 段就是 46 次重请求，提交进度会卡在 1/23。
 * 这里改成一次性建索引：同样的两份数据只取一次，缺失的段再走单段兜底。
 */

export type SegmentCanvasTarget = { nodeId: string; segmentId: string };

type Row = Record<string, unknown>;

const str = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * 索引优先级：
 * 1. 制作稿 `draft.clipGroups`（权威：段 → 节点 + 画布 Clip）；
 * 2. 画布节点 `metadata.segments[].productionClipProjection.targetId`（画布侧投影）。
 * 同一段两边都在时以 clipGroups 为准，避免投影过期指向旧 Clip。
 */
export function buildSegmentTargetIndex(input: { clipGroups?: unknown; nodes?: unknown }): Map<string, SegmentCanvasTarget> {
    const index = new Map<string, SegmentCanvasTarget>();
    for (const group of (Array.isArray(input.clipGroups) ? input.clipGroups : []) as Row[]) {
        const id = str(group?.id);
        const nodeId = str(group?.nodeId);
        const segmentId = str(group?.segmentId);
        if (id && nodeId && segmentId) index.set(id, { nodeId, segmentId });
    }
    for (const node of (Array.isArray(input.nodes) ? input.nodes : []) as Row[]) {
        if (!String(node?.type || "").includes("minimax-h3")) continue;
        const nodeId = str(node?.id);
        const segments = (Array.isArray((node?.metadata as Row | undefined)?.segments) ? (node!.metadata as Row).segments : []) as Row[];
        for (const segment of segments) {
            const targetId = str((segment?.productionClipProjection as Row | undefined)?.targetId);
            const segmentId = str(segment?.id);
            if (!targetId || !segmentId || !nodeId) continue;
            if (index.has(targetId)) continue;
            index.set(targetId, { nodeId, segmentId });
        }
    }
    return index;
}

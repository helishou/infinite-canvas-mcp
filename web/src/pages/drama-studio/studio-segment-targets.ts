/**
 * 段 → 画布 H3 Clip 目标解析：把所有段一次算出来。
 *
 * 批量生成时逐段调用 `resolveSegmentCanvasTargetForPanel` 会为每段各拉一次整张画布
 * （本集 99 节点 / 500KB+）和一份制作稿，23 段就是 46 次重请求，提交进度会卡在 1/23。
 * 这里改成一次性建索引：同样的两份数据只取一次，缺失的段再走单段兜底。
 */

export type SegmentCanvasTarget = { nodeId: string; segmentId: string };

type Row = Record<string, unknown>;

type SegmentSource = { clipGroups?: unknown; nodes?: unknown };

const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const str = (value: unknown) => (typeof value === "string" ? value : "");
const panelId = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";

/** 单段编辑按首个匹配项定位，不用批量索引的去重策略。旧制作稿写回仍沿用 String 转换；
 * 面板只接受字符串和数字，并允许编号 0。映射不全才回退到画布投影，不凭节点顺序猜段。 */
export function findSegmentTarget(input: SegmentSource, id: string, source: "panel" | "operation"): SegmentCanvasTarget | undefined {
    const key = source === "panel" ? panelId : String;
    const optionalKey = source === "panel" ? panelId : (value: unknown) => String(value || "");
    const group = rows(input.clipGroups).find(item => key(item?.id) === id);
    const nodeId = optionalKey(group?.nodeId);
    const segmentId = optionalKey(group?.segmentId);
    if (nodeId && segmentId) return { nodeId, segmentId };
    for (const node of rows(input.nodes)) {
        if (!String(node?.type || "").includes("minimax-h3")) continue;
        for (const clip of rows((node?.metadata as Row | undefined)?.segments)) {
            if (optionalKey((clip?.productionClipProjection as Row | undefined)?.targetId) !== id) continue;
            return { nodeId: key(node.id), segmentId: key(clip.id) };
        }
    }
}

/**
 * 索引优先级：
 * 1. 制作稿 `draft.clipGroups`（权威：段 → 节点 + 画布 Clip）；
 * 2. 画布节点 `metadata.segments[].productionClipProjection.targetId`（画布侧投影）。
 * 同一段两边都在时以 clipGroups 为准，避免投影过期指向旧 Clip。
 */
export function buildSegmentTargetIndex(input: SegmentSource): Map<string, SegmentCanvasTarget> {
    const index = new Map<string, SegmentCanvasTarget>();
    for (const group of rows(input.clipGroups)) {
        const id = str(group?.id);
        const nodeId = str(group?.nodeId);
        const segmentId = str(group?.segmentId);
        if (id && nodeId && segmentId) index.set(id, { nodeId, segmentId });
    }
    for (const node of rows(input.nodes)) {
        if (!String(node?.type || "").includes("minimax-h3")) continue;
        const nodeId = str(node?.id);
        const segments = rows((node?.metadata as Row | undefined)?.segments);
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

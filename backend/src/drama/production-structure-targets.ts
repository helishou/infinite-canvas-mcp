/**
 * 结构编辑（合并/重分组/删段）的目标段必须进入强制投影集合。
 *
 * 合并改了 draft 的镜头分组后，目标段的画布投影（尤其由 Shot 帧窗派生的 duration）
 * 会被 commit 阶段的 readyness 过滤（clipOperations 只放行 ready 或 forced 段）。
 * 合并后 artifact 必然 stale → 目标段不 ready → duration 投影被丢，画布段仍是旧时长,
 * 导致 H3 按旧时长出片缺段。把这些目标段加入 forceBoundaryTargets 即可放行投影。
 */
export function structureEditTargetIds(ops: Array<Record<string, any>>): Set<string> {
    const ids = new Set<string>();
    for (const op of ops) {
        if (!op || typeof op !== "object") continue;
        switch (op.type) {
            case "set_director_segment_group":
                if (op.segmentId) ids.add(String(op.segmentId));
                break;
            case "delete_director_clip":
                if (op.segmentId) ids.add(String(op.segmentId));
                break;
            case "repartition_director_clips":
                for (const segment of Array.isArray(op.segments) ? op.segments : []) {
                    if (segment && typeof segment === "object" && segment.id) ids.add(String(segment.id));
                }
                break;
            default:
                break;
        }
    }
    return ids;
}

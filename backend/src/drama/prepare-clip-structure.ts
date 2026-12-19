import type { EpisodeProductionData, ProductionLayoutPlan, ProductionLayoutReceipt } from "@basketikun/canvas-agent/drama/production-contract";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { applyCanvasProjectOperations, type CanvasOperation } from "../canvas/project-ops.js";
import { clipInputOperations } from "./clip-inputs.js";
import { sourceClipTiming } from "./clip-timing.js";
import { segmentExecutionIndex } from "./segment-execution.js";
import { productionLayoutStableId } from "./production-layout-geometry.js";

type Project = Record<string, unknown> & { nodes: Record<string, any>[] };
type Address = { targetId: string; nodeId: string; segmentId: string };
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value : [];
function conflict(targetId: string, reason: string): never {
    throw Object.assign(new Error(`Clip ${targetId}：${reason}；请核对正式镜头分组和画布落点后重新准备`), {
        code: "CLIP_PROJECTION_CONFLICT", details: { state: "conflict", targetId },
    });
}

/** Plan structural repairs against the original snapshot. No task, binding or canvas is written here. */
export function prepareClipStructure(project: Project, data: EpisodeProductionData, plan: ProductionLayoutPlan,
    selected: ReadonlySet<string>, repairSettings: () => { defaults: Record<string, unknown>; maxAudios: Parameters<typeof clipInputOperations>[9]; chapters: readonly number[] },
    occupied: (targets: string[]) => boolean) {
    const clips: NonNullable<ProductionLayoutReceipt["clips"]> = [], operations: CanvasOperation[] = [];
    if (!data.director || !selected.size) return { project, clips, operations };
    const owner = plan.owner;
    if (owner.kind === "scene") return { project, clips, operations };
    const index = segmentExecutionIndex(project.nodes, { kind: owner.kind, id: owner.id });
    const groups = data.clipGroups.filter(group => selected.has(group.id));
    const active = new Set(data.clipGroups.map(group => group.id));
    const selectedShots = new Set(groups.flatMap(group => group.shotIds));
    const orphanShots = new Set<string>(), retired: Address[] = [];
    for (const node of project.nodes) {
        const meta = node.metadata;
        if (!isH3NodeType(node.type) || meta?.productionArchiveLabel || meta?.productionOwnerKind !== owner.kind || meta.productionOwnerId !== owner.id) continue;
        for (const row of rows(meta.segments)) {
            const targetId = row.productionClipProjection?.targetId;
            if (!targetId || active.has(targetId)) continue;
            const ids = String(row.sourceShotId || row.productionClipProjection?.nextValues?.sourceShotId || "").split("~").filter(Boolean);
            if (!ids.some(id => selectedShots.has(id))) continue;
            if (!index.byTarget.has(targetId) || index.ambiguous.has(targetId)) conflict(targetId, "旧片段的身份不唯一");
            for (const id of ids) orphanShots.add(id);
            retired.push({ targetId, nodeId: node.id, segmentId: row.id });
        }
    }
    const structural = new Set<string>(), freshTargets = new Set<string>();
    const addresses = new Map<string, Address>();
    for (const group of groups) {
        if (index.ambiguous.has(group.id)) conflict(group.id, "有多个画布落点");
        const row = index.byTarget.get(group.id);
        const member = plan.units.find(unit => unit.targets.includes(`segment:${group.id}`) && unit.members.some(member => member.role === "video"))
            ?.members.find(member => member.role === "video");
        if (!member) conflict(group.id, "布局中没有正式视频节点");
        const nodeId = member.nodeId, segmentId = row?.segmentId || productionLayoutStableId("clip", owner.id, group.id);
        const node = project.nodes.find(n => n.id === nodeId);
        if (row && row.nodeId !== nodeId || node && (!isH3NodeType(node.type) || node.metadata?.productionArchiveLabel
            || node.metadata?.productionOwnerKind && node.metadata.productionOwnerKind !== owner.kind
            || node.metadata?.productionOwnerId && node.metadata.productionOwnerId !== owner.id
            || !row && rows(node.metadata?.segments).some(clip => clip.id === segmentId))) conflict(group.id, "布局地址已被其他节点或片段占用");
        const address = { targetId: group.id, nodeId, segmentId };
        addresses.set(group.id, address);
        clips.push({ state: row ? "reused" : "created", ...address });
        const timing = sourceClipTiming(data.director.source, group);
        if (group.shotIds.some(id => orphanShots.has(id)) || row && timing && (
            row.clip.sourceShotId !== group.shotIds.join("~") || Number(row.clip.duration) !== timing?.duration)) {
            if (!timing || group.shotIds.some(id => data.clipGroups.filter(other => other.shotIds.includes(id)).length !== 1))
                conflict(group.id, "镜头归属或时长不唯一");
            structural.add(group.id);
            if (!row) freshTargets.add(group.id);
        }
    }
    if (!structural.size) return { project, clips, operations, addresses };
    if (occupied([...structural, ...retired.map(item => item.targetId)])) conflict([...structural].join("、"), "Clip 正在执行任务");
    // Do not adopt orphan IDs by Shot overlap, or sweep unrelated production rows.
    const projection = { ...data, clipGroups: data.clipGroups.map(group => {
        const address = addresses.get(group.id);
        return address ? { ...group, nodeId: address.nodeId, segmentId: address.segmentId } : group;
    }) };
    const { defaults, maxAudios, chapters } = repairSettings();
    const draft = clipInputOperations(project, projection, plan, defaults, structural, structural, undefined, undefined, undefined,
        maxAudios, chapters, { targets: structural, freshTargets });
    // The general projector may suggest adopting unrelated legacy nodes; preparation only owns these targets.
    operations.push(...draft.operations.filter(op => !(op.type === "update_node" && (op.metadata as any)?.productionOwnerKind)));
    const aligned = structuredClone(project);
    applyCanvasProjectOperations(aligned, structuredClone(operations));
    const after = segmentExecutionIndex(aligned.nodes, { kind: owner.kind, id: owner.id });
    for (const group of groups.filter(item => structural.has(item.id))) {
        const row = after.byTarget.get(group.id);
        if (!row || row.clip.sourceShotId !== group.shotIds.join("~") || Number(row.clip.duration) !== sourceClipTiming(data.director.source, group)?.duration)
            conflict(group.id, "修复后无法核实画布上的镜头分组");
    }
    for (const old of retired) {
        if (after.byTarget.has(old.targetId)) conflict(old.targetId, "旧片段仍位于活动时间线");
        const archive = operations.find(op => op.type === "add_node" && (op.metadata as any)?.productionArchiveLabel
            && rows((op.metadata as any).segments).some(row => row.productionClipProjection?.targetId === old.targetId && row.id === old.segmentId));
        clips.push({ state: "retired", ...old, ...(archive ? { archiveNodeId: String(archive.id) } : {}) });
    }
    return { project: aligned, clips, operations, addresses };
}

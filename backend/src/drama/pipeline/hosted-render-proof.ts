import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { isDeepStrictEqual } from "node:util";
import { withH3ParameterEdits } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import type { BackendDatabase, CanvasProject } from "../../db.js";
import type { DeliveryFrame } from "../../engine-contract/video-concat.js";
import { effectiveTargetInput, inputHash } from "../canvas-inputs.js";
import type { EpisodeProductionService } from "../production.js";
import type { SelectedRenderClip } from "../final-composer.js";

export type HostedClip = { targetId: string; nodeId: string; segmentId: string; sourceTaskId: string; storageKey: string; nativeWidth: number; nativeHeight: number };
export type HostedIntent = { runId: string; clips: HostedClip[]; format?: DeliveryFrame };
type Row = Record<string, any>;
const segment = (project: CanvasProject, c: HostedClip) => (project.nodes as Row[]).find(n => n.id === c.nodeId)?.metadata?.segments?.find((s: Row) => s.id === c.segmentId);
const fail = (why: string): never => { throw new Error("托管成片核验失败：" + why); };

/** Overlay authorized runtime-only settings on a disposable selection view; never edit the canvas. */
export function hostedSelectionProject(db: BackendDatabase, production: EpisodeProductionService, episodeId: string,
    project: CanvasProject | null, sourceHash: string | undefined, intent?: HostedIntent): CanvasProject | null {
    if (!intent) return project;
    const batch = production.getBatch(episodeId, intent.runId), snap = batch?.executionSnapshot;
    const host = batch?.settings.hosted as Row | undefined;
    if (!host || !snap || !project || snap.canvasId !== project.id || !sourceHash || snap.sourceHash !== sourceHash)
        return fail("运行来源或制作稿已变更，已保留当前成片");
    const settings = host.videoSettings as Row | undefined;
    const view = structuredClone(project);
    const defaults = db.canvasEditorDefaults(project.id);
    for (const c of intent.clips) {
        const target = snap.targets.find(t => t.id === "segment:" + c.targetId);
        if (!target || target.nodeId !== c.nodeId || target.segmentId !== c.segmentId
            || inputHash(effectiveTargetInput(project, c.nodeId, c.segmentId, defaults)) !== target.inputHash)
            return fail("Clip " + c.targetId + " 的画布输入与运行开始时不同，已保留当前成片");
        const member = host.clips?.find((m: Row) => m.targetId === c.targetId);
        const meta = member?.targetMetadata;
        const live = segment(view, c);
        if (!meta || !live) return fail("冻结分段不存在");
        // A random seed is resolved once when H3 freezes the parent plan. It is
        // intentionally never persisted to the editable Clip. Compare this take
        // under its own seed, never another run's plan or a new random draw.
        const parent = member?.taskId === c.sourceTaskId ? db.getTask(c.sourceTaskId) : null;
        const run = parent?.input.runPlan as Row | undefined;
        if (run) {
            const plans = run.plans?.filter((p: Row) => p.nodeId === c.nodeId && p.segmentId === c.segmentId);
            const plan = plans?.length === 1 ? plans[0] : undefined;
            const frozen = run.project && segment(run.project, c);
            if (!plan || !frozen || !parent || parent.input.projectId !== project.id || (run.project.id != null && run.project.id !== project.id) || parent.kind !== "canvas-h3-run" || parent.status !== "succeeded"
                || parent.projectId !== project.id || parent.nodeId !== c.nodeId || !plan.hostedInputFingerprint
                || plan.hostedInputFingerprint !== meta.inputFingerprint || plan.canvasInputHash !== target.inputHash)
                return fail("Clip " + c.targetId + " 缺少原托管计划");
            if (frozen.noiseSeedMode === "random") {
                const take = selectedH3Take(live), child = typeof take?.taskId === "string" ? db.getTask(take.taskId) : null;
                const binding = child?.params.canvasBinding as Row | undefined;
                const e = db.listTaskEvents(parent.id).filter(row => ["clip_completed","clip_reused"].includes(row.type)
                    && row.payload.nodeId === c.nodeId && row.payload.segmentId === c.segmentId);
                const used = child?.input.params as Row | undefined;
                if (!Number.isSafeInteger(frozen.seed) || frozen.seed !== frozen.noiseSeed || !child || child.id !== member.childTaskId
                    || !binding || binding.generationLogId !== take?.generationLogId || binding.segmentId !== c.segmentId
                    || e.length !== 1 || e[0].payload.childTaskId !== child.id || !live.cacheFingerprint || e[0].payload.fingerprint !== live.cacheFingerprint
                    || (used?.seed != null && used.seed !== frozen.seed) || (used?.noiseSeed != null && used.noiseSeed !== frozen.noiseSeed))
                    return fail("Clip " + c.targetId + " 的运行种子与所选子任务凭证不一致");
                Object.assign(live, {seed: frozen.seed, noiseSeed: frozen.noiseSeed, noiseSeedMode: "random"});
            }
        }
        if (!settings) continue;
        Object.assign(live, withH3ParameterEdits(live, {
            ...(settings.model ? {selectedVideoModel: meta.model, selectedVideoModelEnabled: true} : {}),
            ...(settings.resolution || settings.aspectRatio ? {aspectRatio: meta.aspectRatio, megapixels: meta.megapixels} : {}),
        }));
    }
    return view;
}

export function assertHostedInputs(db: BackendDatabase, production: EpisodeProductionService, episodeId: string,
    canvasId: string, intent: HostedIntent, selected: SelectedRenderClip[]) {
    const batch = production.getBatch(episodeId, intent.runId), host = batch?.settings.hosted as Row | undefined;
    const ids = intent.clips.map(c => c.targetId);
    if (!batch || !host?.autoRender || batch.pauseRequested || !["running","composing","succeeded"].includes(batch.status)
        || !ids.length || new Set(ids).size !== ids.length || !isDeepStrictEqual(ids, batch.plan.clipGroupIds)
        || selected.length !== ids.length || !Array.isArray(host.clips) || host.clips.length !== ids.length)
        return fail("本轮授权、分段顺序或完成状态不一致");
    const events = new Map<string, ReturnType<BackendDatabase["listTaskEvents"]>>();
    const project = db.getCanvasProject(canvasId);
    for (const [i,c] of intent.clips.entries()) {
        const s = selected[i], rows = batch.submitted.filter(r => r.kind === "h3" && r.id === "segment:" + c.targetId);
        const member = host.clips.find((m: Row) => m.targetId === c.targetId);
        const row = rows[0], m = member?.targetMetadata;
        if (rows.length !== 1 || row.status !== "succeeded" || row.taskId !== c.sourceTaskId || row.projectId !== canvasId
            || row.nodeId !== c.nodeId || row.segmentId !== c.segmentId || member?.status !== "succeeded"
            || member.taskId !== row.taskId || member.storageKey !== c.storageKey || !m
            || m.width !== c.nativeWidth || m.height !== c.nativeHeight || ![m.width,m.height].every(v => Number.isSafeInteger(v) && v > 0)
            || (intent.format && (m.finalWidth !== intent.format.width || m.finalHeight !== intent.format.height))
            || !s?.selected || !(s.duration > 0) || s.targetId !== c.targetId || s.nodeId !== c.nodeId || s.segmentId !== c.segmentId || s.storageKey !== c.storageKey)
            return fail("分段 " + c.targetId + " 尚未成功或与本轮选片不符");
        const parent = db.getTask(row.taskId), child = db.getTask(s.sourceTaskId);
        if (!parent || parent.kind !== "canvas-h3-run" || parent.status !== "succeeded" || parent.projectId !== canvasId || parent.nodeId !== c.nodeId
            || !child || child.kind !== "canvas-video" || child.status !== "succeeded" || child.projectId !== canvasId || child.nodeId !== c.nodeId
            || child.segmentId !== c.segmentId || !child.outputs.some(o => o.storageKey === c.storageKey) || child.id !== member.childTaskId)
            return fail("分段 " + c.targetId + " 缺少原始成功任务");
        const es = events.get(parent.id) ?? db.listTaskEvents(parent.id);
        events.set(parent.id, es);
        const proofs = es.filter(e => ["clip_completed","clip_reused","specification_mismatch"].includes(e.type) && e.payload.nodeId === c.nodeId && e.payload.segmentId === c.segmentId);
        const p = proofs[0]?.payload as Row | undefined;
        const parentId = child.parentTaskId || child.params.parentTaskId || child.input.parentTaskId;
        if (!p || proofs.length !== 1 || p.childTaskId !== child.id || p.output?.storageKey !== c.storageKey
            || !(proofs[0].type === "clip_completed" && parentId === parent.id
                || proofs[0].type === "clip_reused" && host.forceRegenerate === false && p.originalParentTaskId === parentId
                && p.generationLogId === s.generationLogId && p.hostedInputFingerprint && p.hostedInputFingerprint === m.inputFingerprint
                && p.fingerprint && project && p.fingerprint === segment(project,c)?.cacheFingerprint))
            return fail("分段 " + c.targetId + " 缺少同一运行完成凭证");
    }
}

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { EpisodeProductionService, ProductionBatch } from "./production.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import type { Stores } from "../stores/types.js";
import type { FrozenHostedH3Clip, freezeHostedH3Clip, launchFrozenHostedH3Clip } from "../canvas/hosted-h3.js";
import { hostedUnits, type HostedClip, type HostedSnapshot, type ScheduleHostedRender } from "./hosted-episode.js";

export type HostedExecutionPorts = {
    freeze?: typeof freezeHostedH3Clip;
    launch?: typeof launchFrozenHostedH3Clip;
    scheduleHostedRender?: ScheduleHostedRender;
    // Injection for isolated integration tests; production uses the configured account/provider limits.
    delay?: (ms: number) => Promise<void>;
};
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" ? (v as Record<string, any>) : {});
const stable = (episodeId: string, runId: string, unit: HostedClip[]) =>
    "hosted-h3-" +
    createHash("sha256")
        .update(JSON.stringify([episodeId, runId, unit.map((c) => [c.targetId, c.attempt || 1])]))
        .digest("hex")
        .slice(0, 40);
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const terminal = (s: string) => s === "failed" || s === "succeeded" || s === "cancelled";
const confirmed = (c: HostedClip) => c.status === "succeeded" && !!c.taskId && !!c.storageKey;
const writeIf = (v: unknown, next: unknown) => JSON.stringify(v) !== JSON.stringify(next);
function exactOutput(stores: Stores, taskId: string, c: HostedClip, canvasId: string, force: boolean) {
    const task = stores.tasks.get(taskId);
    if (!task || task.kind !== "canvas-h3-run" || task.projectId !== canvasId || task.nodeId !== c.nodeId) return;
    const event = stores.tasks
        .events(taskId)
        .findLast(
            (e) =>
                (e.type === "clip_completed" || e.type === "clip_reused" || e.type === "specification_mismatch") &&
                e.payload.nodeId === c.nodeId &&
                e.payload.segmentId === c.segmentId,
        );
    if (!event || event.type === "specification_mismatch" || (force && event.type === "clip_reused")) return;
    const payload = event.payload,
        output = obj(payload.output),
        key = output.storageKey;
    if (typeof key !== "string" || !key) return;
    const childId = typeof payload.childTaskId === "string" ? payload.childTaskId : undefined;
    const child = childId ? stores.tasks.get(childId) : undefined;
    if (
        event.type === "clip_completed" &&
        (!child ||
            child.status !== "succeeded" ||
            child.projectId !== canvasId ||
            child.nodeId !== c.nodeId ||
            child.segmentId !== c.segmentId ||
            (child.parentTaskId || child.params.parentTaskId || child.input.parentTaskId) !== taskId)
    )
        return;
    if (event.type === "clip_reused") {
        const log = typeof payload.generationLogId === "string" ? stores.logs.get(payload.generationLogId) : undefined;
        if (
            !child ||
            child.kind !== "canvas-video" ||
            child.status !== "succeeded" ||
            child.projectId !== canvasId ||
            child.nodeId !== c.nodeId ||
            child.segmentId !== c.segmentId ||
            !log ||
            log.status !== "success" ||
            log.runtimeTaskId !== child.id ||
            log.projectId !== canvasId ||
            log.nodeId !== c.nodeId ||
            log.segmentId !== c.segmentId ||
            !log.outputs.some((o) => o.storageKey === key) ||
            !child.outputs.some((o) => o.storageKey === key)
        )
            return;
    }
    const media = stores.media.meta(key);
    if (!media?.mimeType.startsWith("video/")) return;
    const f = statSync(media.filePath, { throwIfNoEntry: false });
    if (!f?.isFile() || f.size <= 0 || (media.bytes > 0 && media.bytes !== f.size)) return;
    const events = childId ? stores.tasks.events(childId) : [],
        accepted = events.findLast((e) => e.type === "engine_submitted");
    const requestId = accepted?.payload.requestId,
        request =
            typeof requestId === "string" && requestId
                ? events.findLast((e) => e.type === "engine_video_request" && e.payload.requestId === requestId)
                : undefined;
    const used = typeof request?.payload.model === "string" ? request.payload.model : undefined;
    const effective = obj(request?.payload.effectiveSize),
        actualRequestSize =
            typeof effective.size === "string" &&
            Number.isSafeInteger(effective.width) &&
            Number.isSafeInteger(effective.height)
                ? { width: Number(effective.width), height: Number(effective.height), size: effective.size }
                : undefined;
    return {
        storageKey: key,
        childTaskId: childId,
        actualModel: used,
        actualRequestSize,
        actualWidth: media.width || undefined,
        actualHeight: media.height || undefined,
    };
}
/** A replay of the existing production batch, never a new chain of generation jobs. */
export async function runHostedEpisode(
    service: EpisodeProductionService,
    stores: Stores,
    generation: CanvasGenerationService,
    id: string,
    runId: string,
    ports: HostedExecutionPorts,
) {
    const current = () => service.getBatch(id, runId)!;
    const save = (fn: Parameters<EpisodeProductionService["mutateHosted"]>[2], snapshot = false) =>
        service.mutateHosted(id, runId, fn, snapshot);
    const delay = ports.delay || ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    let batch = current(),
        host = batch.hosted!;
    if (!host.prepared && !host.cancelled && !batch.pauseRequested) {
        const frozen: Record<string, FrozenHostedH3Clip> = Object.create(null),
            errors = new Map<string, string>();
        const snapshot = batch.executionSnapshot!;
        const freeze = ports.freeze ?? (await import("../canvas/hosted-h3.js")).freezeHostedH3Clip;
        // Capture every eligible unit before any paid submission, including units waiting for a tail.
        for (const unit of hostedUnits(host)) {
            const [head] = unit;
            if (unit.some((c) => c.status === "blocked" || !c.nodeId || !c.segmentId)) {
                for (const c of unit) errors.set(c.targetId, c.reason || "本轮原生连续组有缺失的输入");
                continue;
            }
            try {
                const prev = host.clips.find((c) => c.targetId === head.predecessorTargetId);
                frozen[head.targetId] = await freeze(stores, {
                    project: snapshot.project,
                    defaults: snapshot.defaults,
                    nodeId: head.nodeId!,
                    segmentIds: unit.map((c) => c.segmentId!),
                    forceRegenerate: host.forceRegenerate,
                    ...(host.videoSettings ? { videoSettings: host.videoSettings } : {}),
                    ...(prev?.nodeId && prev.segmentId
                        ? { predecessor: { nodeId: prev.nodeId, segmentId: prev.segmentId } }
                        : {}),
                });
            } catch (e) {
                for (const c of unit) errors.set(c.targetId, err(e));
            }
        }
        batch = save((h, b, s) => {
            if (h.prepared || h.cancelled || b.pauseRequested) return false;
            h.prepared = true;
            s.hostedUnits = frozen;
            for (const c of h.clips) {
                const error = errors.get(c.targetId);
                if (error) {
                    c.status = "blocked";
                    c.reason = error;
                }
            }
            for (const unit of hostedUnits(h))
                for (const c of unit)
                    c.targetMetadata = frozen[unit[0].targetId]?.targetMetadata.find((m) => m.segmentId === c.segmentId);
            b.status = "running";
            return true;
        }, true);
    }
    // H3 owns each provider task, event and timeout. Poll only exact task IDs; a waiting
    // tail or a blocked branch cannot hold a slot used by independent branches.
    for (;;) {
        batch = current();
        host = batch.hosted!;
        const snapshot = batch.executionSnapshot as HostedSnapshot;
        if (!host.prepared && !host.cancelled) return;
        let changed = false;
        for (const unit of hostedUnits(host)) {
            const pending = unit.filter((c) => c.status === "running" && c.taskId);
            if (!pending.length) continue;
            const taskId = pending[0].taskId!,
                task = stores.tasks.get(taskId);
            const lost =
                !task && (!!stores.tasks.getTombstone(taskId) || Date.now() - (pending[0].claimedAt || 0) >= 120_000);
            if (!lost && (!task || !terminal(task.status))) continue;
            const results = pending.map((c) => {
                try {
                    return lost
                        ? service.hostedOriginalTake(id, runId, c.targetId, taskId)
                        : exactOutput(stores, taskId, c, snapshot.canvasId, host.forceRegenerate);
                } catch {
                    return undefined;
                }
            });
            save((h, b) => {
                let updated = false;
                for (const [i, c] of pending.entries()) {
                    const dst = h.clips.find((d) => d.targetId === c.targetId)!;
                    if (dst.taskId !== taskId || dst.status !== "running") continue;
                    const receipt = results[i],
                        entry = b.submitted.find((s) => s.id === "segment:" + c.targetId && s.taskId === taskId);
                    if (receipt) {
                        Object.assign(dst, receipt, { status: "succeeded", reason: undefined });
                        if (entry) entry.status = "succeeded";
                    } else {
                        const uncertain =
                            lost ||
                            task?.status === "succeeded" ||
                            Boolean(task?.error?.includes("ENGINE_VIDEO_RECEIPT")) ||
                            task?.result?.phase === "awaiting_submission_reconciliation" ||
                            task?.result?.phase === "submission_archived_unverified";
                        Object.assign(dst, {
                            status: "blocked",
                            reason: task?.error || "未核实原任务的本段成片，保留原任务号，未重提",
                            uncertain,
                            retryable: !uncertain && unit.length === 1,
                        });
                        if (entry) entry.status = "failed";
                    }
                    updated = true;
                }
                return updated;
            });
            changed = true;
        }
        if (changed) continue;
        if (host.cancelled && !host.clips.some((c) => c.status === "running")) {
            save((h, b) => {
                if (b.status === "cancelled") return false;
                b.status = "cancelled";
                return true;
            });
            return;
        }
        if (batch.pauseRequested || batch.status === "paused") {
            if (host.clips.some((c) => c.status === "running")) {
                await delay(500);
                continue;
            }
            return;
        }
        if (!host.cancelled) {
            const units = hostedUnits(host);
            let active = units.filter((u) => u.some((c) => c.status === "running")).length;
            for (const unit of units) {
                const head = unit[0],
                    prev = host.clips.find((c) => c.targetId === head.predecessorTargetId);
                if (!unit.every((c) => c.status === "queued" || c.status === "waiting")) continue;
                if (prev?.status === "blocked" || prev?.status === "cancelled") {
                    save((h) => {
                        let write = false;
                        for (const c of h.clips.filter(
                            (c) => unit.some((i) => i.targetId === c.targetId) && ["waiting", "queued"].includes(c.status),
                        )) {
                            c.status = "blocked";
                            c.reason = "本轮前序 " + prev.targetId + " 尚无成功回执";
                            write = true;
                        }
                        return write;
                    });
                    changed = true;
                    continue;
                }
                if (prev && !confirmed(prev)) continue;
                if (active >= 2) continue;
                const taskId = stable(id, runId, unit),
                    frozen = snapshot.hostedUnits?.[head.targetId];
                const launch = ports.launch ?? (await import("../canvas/hosted-h3.js")).launchFrozenHostedH3Clip;
                if (!frozen) throw new Error("缺少已冻结的本轮 H3 计划");
                let claimed = false;
                save((h, b) => {
                    const members = unit.map((c) => h.clips.find((n) => n.targetId === c.targetId)!);
                    const dep = h.clips.find((c) => c.targetId === head.predecessorTargetId);
                    if (
                        h.cancelled ||
                        b.pauseRequested ||
                        !["running", "pending"].includes(b.status) ||
                        !members.every((c) => c.status === "queued" || c.status === "waiting") ||
                        (dep && !confirmed(dep))
                    )
                        return false;
                    if (hostedUnits(h).filter((u) => u.some((c) => c.status === "running")).length >= 2) return false;
                    b.status = "running";
                    claimed = true;
                    for (const c of members) {
                        Object.assign(c, { status: "running", taskId, claimedAt: Date.now(), reason: undefined });
                        const entry = {
                            id: "segment:" + c.targetId,
                            kind: "h3" as const,
                            projectId: snapshot.canvasId,
                            nodeId: c.nodeId,
                            segmentId: c.segmentId,
                            taskId,
                            status: "running" as const,
                        };
                        b.submitted = b.submitted.filter((e) => e.id !== entry.id);
                        b.submitted.push(entry);
                    }
                    return true;
                });
                if (!claimed) continue;
                active++;
                changed = true;
                try {
                    if (!stores.tasks.get(taskId)) {
                        if (stores.tasks.getTombstone(taskId)) throw new Error("原任务已清理，不重复提交");
                        const started = await launch(
                            generation,
                            frozen,
                            taskId,
                            prev
                                ? {
                                      taskId: prev.taskId!,
                                      nodeId: prev.nodeId!,
                                      segmentId: prev.segmentId!,
                                      storageKey: prev.storageKey!,
                                  }
                                : undefined,
                        );
                        if (started.taskId !== taskId) throw new Error("H3 返回了其他任务 ID");
                    }
                } catch (e) {
                    if (!stores.tasks.get(taskId))
                        save((h) => {
                            let wrote = false;
                            for (const c of h.clips.filter((c) => c.status === "running" && c.taskId === taskId)) {
                                c.status = "blocked";
                                c.uncertain = true;
                                c.reason = err(e);
                                wrote = true;
                            }
                            return wrote;
                        });
                }
            }
        }
        if (changed) continue;
        if (host.clips.some((c) => c.status === "running")) {
            await delay(500);
            continue;
        }
        if (host.clips.every(confirmed) && host.autoRender) {
            const format = host.clips[0]?.targetMetadata,
                clips = host.clips.map((c) => ({
                    targetId: c.targetId,
                    nodeId: c.nodeId!,
                    segmentId: c.segmentId!,
                    sourceTaskId: c.taskId!,
                    storageKey: c.storageKey!,
                    nativeWidth: c.targetMetadata?.width || 0,
                    nativeHeight: c.targetMetadata?.height || 0,
                }));
            let result: Awaited<ReturnType<ScheduleHostedRender>>;
            try {
                result = ports.scheduleHostedRender
                    ? await ports.scheduleHostedRender(
                          id,
                          runId,
                          clips,
                          format ? { width: format.finalWidth, height: format.finalHeight } : undefined,
                          host.retryComposition,
                      )
                    : { status: "failed" as const, jobId: "", error: "当前服务未配置本轮成片合成" };
            } catch (e) {
                result = {
                    status: "failed",
                    jobId: host.composition?.jobId || "",
                    taskId: host.composition?.taskId,
                    error: err(e),
                };
            }
            save((h, b) => {
                if (h.cancelled || b.pauseRequested) return false;
                const changed = writeIf(h.composition, result);
                h.composition = result;
                delete h.retryComposition;
                const status =
                    result.status === "composing" ? "running" : result.status === "completed" ? "succeeded" : "failed";
                const old = b.status;
                b.status = status;
                b.error = result.error || null;
                return changed || old !== status;
            });
            if (result.status === "composing") {
                await delay(750);
                continue;
            }
            return;
        }
        const settled = save((h, b) => {
            if (h.cancelled || b.pauseRequested || h.clips.some((c) => c.status === "running")) return false;
            for (const c of h.clips)
                if (c.status === "waiting" || c.status === "queued") {
                    c.status = "blocked";
                    c.reason = "无法解析本轮前序，未提交";
                }
            const failed = h.clips.filter((c) => c.status === "blocked"),
                status = failed.length ? "failed" : "succeeded";
            const changed = b.status !== status;
            b.status = status;
            b.error = failed.length ? failed.map((c) => c.targetId + ": " + c.reason).join("；") : null;
            return changed;
        });
        if (settled.status === "running" || settled.status === "pending") continue;
        return;
    }
}

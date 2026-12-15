import crypto from "node:crypto";
import { inspectH3Result } from "@basketikun/media-engine/canvas/h3-execution-contract";
import type { BackendDatabase, CanvasProject } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { GenerationLog } from "../engine-contract/contracts.js";
import type { Stores } from "../stores/types.js";
import type { CanvasCommit } from "../canvas/collaboration.js";
import { effectiveTargetInput, inputHash } from "./canvas-inputs.js";
import { latestClipVideoReceiptId } from "./clip-generation-receipt.js";
import { isOwnedH3ExecutionNode, readSegmentExecutions, type SegmentExecution, type SegmentExecutionOwner } from "./segment-execution.js";

/**
 * 影策 `ReprocessDramaSegmentVideo` 的本地对应：视频已由模型生成并归档，
 * 但结果回写（规格核验后写回 Clip）失败时，只重放这段本地后处理。
 *
 * 全程不提交生成模型、不新建任务、不产生扣费：仅重新核验已归档媒体，
 * 核验通过后由 Backend 以 runtimeWrite 权威写回同一 storageKey（保留历史 results 与缓存身份）。
 */

export type VideoReprocessDeps = {
    db: BackendDatabase;
    stores: Stores;
    events?: BackendEventBus;
};

export class VideoReprocessFailure extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status = 400,
        readonly details: Record<string, unknown> = {},
    ) { super(message); }
}

export type VideoReprocessCandidate = {
    projectId: string;
    nodeId: string;
    segmentId: string;
    log: GenerationLog;
    output: Record<string, unknown>;
    storageKey: string;
    alreadyReady: boolean;
};

const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function videoOutput(log: GenerationLog): Record<string, unknown> | null {
    return log.outputs.find((item) =>
        String(item.mimeType || "video/mp4").startsWith("video/") && String(item.storageKey || "").trim()
    ) || null;
}

const running = new Set(["queued", "running", "loading", "generating", "awaiting_confirmation"]);

function clipOf(project: CanvasProject, scope: { owner: SegmentExecutionOwner; segmentId: string; nodeId?: string }) {
    const candidates = (Array.isArray(project.nodes) ? project.nodes : []).flatMap((raw) => {
        const node = record(raw);
        if (!isOwnedH3ExecutionNode(node, scope.owner) || (scope.nodeId && scope.nodeId !== node.id)) return [];
        const metadata = record(node.metadata);
        return (Array.isArray(metadata.segments) ? metadata.segments : []).flatMap((item, index) => {
            const clip = record(item);
            return clip.id === scope.segmentId ? [{ clip, index, nodeId: String(node.id || ""), nodeTaskId: String(metadata.runtimeTaskId || "") }] : [];
        });
    }).filter(candidate => candidate.nodeId);
    if (candidates.length > 1) throw new VideoReprocessFailure("SEGMENT_AMBIGUOUS", "同一 Clip ID 对应多个活动节点，无法安全重处理", 409);
    return candidates[0];
}

function scopedReceipt(log: GenerationLog | null, projectId: string, nodeId: string, segmentId: string): log is GenerationLog {
    return log?.projectId === projectId && log.nodeId === nodeId && log.segmentId === segmentId;
}

function receiptTask(db: BackendDatabase, log: GenerationLog) {
    const task = log.runtimeTaskId ? db.getTask(log.runtimeTaskId) : null;
    if (!task) return null; // A finished legacy receipt can outlive its task row.
    const binding = record(task.params.canvasBinding);
    for (const [key, expected] of [["projectId", log.projectId], ["nodeId", log.nodeId], ["segmentId", log.segmentId]] as const) {
        if ((task[key] && task[key] !== expected) || (binding[key] && binding[key] !== expected))
            throw new VideoReprocessFailure("REPROCESS_RECEIPT_MISMATCH", "历史回执与本次生成任务的画布绑定不一致", 409);
    }
    if (binding.generationLogId && binding.generationLogId !== log.id)
        throw new VideoReprocessFailure("REPROCESS_RECEIPT_MISMATCH", "历史回执不属于本次生成任务", 409);
    return task;
}

function noVideo(segmentId: string): never {
    throw new VideoReprocessFailure("NO_GENERATED_VIDEO", "本段最近一次视频尝试没有已生成并归档的视频，请重新生成", 409, { segmentId });
}

type Scope = { owner: SegmentExecutionOwner; nodeId?: string; execution?: SegmentExecution };

/** The public segment ID is a physical Clip ID, never a guess based on time or title. */
export function findReprocessableVideo(deps: VideoReprocessDeps, episodeId: string, segmentId: string): VideoReprocessCandidate {
    const { db } = deps;
    const episode = db.getDramaEpisode(episodeId);
    if (!episode) throw new VideoReprocessFailure("EPISODE_NOT_FOUND", "剧集不存在", 404);
    const projectId = String(episode.canvasId || "");
    if (!projectId) throw new VideoReprocessFailure("EPISODE_CANVAS_MISSING", "剧集尚未绑定画布，没有可重处理的视频", 409);
    const project = db.getCanvasProject(projectId);
    if (!project) throw new VideoReprocessFailure("CANVAS_MISSING", "剧集画布不存在", 404);
    return findReprocessableVideoOnCanvas(db, project, segmentId, { owner: { kind: "episode", id: episodeId } });
}

/** The draft projection can also supply the already resolved node/execution. */
export function findReprocessableVideoOnCanvas(db: BackendDatabase, project: CanvasProject, segmentId: string, scope: Scope): VideoReprocessCandidate {
    const projectId = project.id;
    const target = clipOf(project, { ...scope, segmentId });
    if (!target) return noVideo(segmentId);
    const { nodeId, clip, nodeTaskId } = target;
    const taskId = String(clip.runtimeTaskId || clip.runtimeRunId || "");
    const parentTaskId = String(clip.parentTaskId || "");
    const targetId = String(record(clip.productionClipProjection).targetId || segmentId);
    const execution = Object.hasOwn(scope, "execution") ? scope.execution : readSegmentExecutions(db, scope.owner, projectId,
        new Map([[targetId, { targetId, nodeId, segmentId, taskId, parentTaskId, nodeTaskId }]])).get(targetId);
    if (running.has(String(execution?.status || "")) || running.has(String(clip.status || ""))) throw new VideoReprocessFailure(
        "GENERATION_IN_FLIGHT", "本段视频任务仍在运行，请等待终态后再处理", 409, { taskId: execution?.taskId || taskId || parentTaskId },
    );
    if ((taskId || parentTaskId) && !execution) throw new VideoReprocessFailure(
        "REPROCESS_RECEIPT_MISMATCH", "无法核验本段当前任务归属，不能用旧日志恢复", 409,
    );

    const activeKey = String(clip.resultStorageKey || "");
    const ready = String(clip.status || "") === "success" && !!activeKey;
    const activeLogId = ready ? String((Array.isArray(clip.results) ? clip.results : []).map(record)
        .findLast(item => item.storageKey === activeKey)?.generationLogId || "") : "";
    const id = activeLogId || latestClipVideoReceiptId(db.db, { projectId, nodeId, segmentId, taskId: execution?.taskId }, "attempt");
    const log = id ? db.getGenerationLog(id) : null;
    if (!scopedReceipt(log, projectId, nodeId, segmentId)) return noVideo(segmentId);
    const task = receiptTask(db, log);
    if (running.has(log.status) || running.has(task?.status || "")) throw new VideoReprocessFailure(
        "GENERATION_IN_FLIGHT", "本段视频任务仍在运行，请等待终态后再处理", 409, { taskId: task?.id || log.runtimeTaskId },
    );
    const output = videoOutput(log);
    if (!output) return noVideo(segmentId);
    const storageKey = String(output.storageKey || "");
    if (ready && storageKey === activeKey && log.status === "success") return { projectId, nodeId, segmentId, log, output, storageKey, alreadyReady: true };
    if (ready || !["failed", "cancelled"].includes(log.status)) throw new VideoReprocessFailure(
        "NOT_POSTPROCESS_FAILURE", "当前视频不是可恢复的后处理失败；如需采用旧视频，请在历史中明确选择", 409,
    );

    if (scope.owner.kind === "episode") assertNotArchived(db, scope.owner.id);
    return { projectId, nodeId, segmentId, log, output, storageKey, alreadyReady: false };
}

function selectedInput(db: BackendDatabase, candidate: VideoReprocessCandidate, project?: CanvasProject | null) {
    project ??= db.getCanvasProject(candidate.projectId);
    if (!project) throw new VideoReprocessFailure("CANVAS_MISSING", "剧集画布不存在", 404);
    try {
        return inputHash(effectiveTargetInput(project, candidate.nodeId, candidate.segmentId, db.canvasEditorDefaults(project.id)));
    } catch {
        throw new VideoReprocessFailure("REPROCESS_TARGET_CHANGED", "本段输入无法核验，请先刷新并核对 Clip", 409);
    }
}

function alreadyReady(db: BackendDatabase, candidate: VideoReprocessCandidate) {
    return { ok: true as const, reprocessed: false, alreadyReady: true as const, code: "ALREADY_READY", message: "视频已经是当前结果，无需重处理",
        storageKey: candidate.storageKey, revision: Number(db.getCanvasProject(candidate.projectId)?.revision || 0) };
}

function assertNotArchived(db: BackendDatabase, episodeId: string) {
    if (db.db.prepare("SELECT 1 FROM episode_productions WHERE episode_id=? AND archived_at IS NOT NULL").get(episodeId))
        throw new VideoReprocessFailure("PRODUCTION_ARCHIVED", "该分集已归档，不能替换视频结果", 409);
}

/**
 * 重跑本地后处理：重新核验已归档媒体（ffprobe + 规格对比，纯本地、不调模型），
 * 通过才把同一 storageKey 重新写成 Clip 的当前结果，并把日志从 failed 收口为 success。
 */
export async function reprocessSegmentVideo(deps: VideoReprocessDeps, episodeId: string, segmentId: string) {
    const { db, stores, events } = deps;
    const candidate = findReprocessableVideo(deps, episodeId, segmentId);
    const { projectId, nodeId, log, output, storageKey } = candidate;

    if (candidate.alreadyReady) return alreadyReady(db, candidate);
    const baseline = selectedInput(db, candidate);

    const media = stores.media.meta(storageKey);
    if (!media) throw new VideoReprocessFailure("MEDIA_MISSING", "已生成的视频媒体已丢失，无法只重跑后处理，请重新生成", 409, { storageKey });
    if (!media.mimeType.startsWith("video/")) throw new VideoReprocessFailure("REPROCESS_RECEIPT_MISMATCH", "历史回执未指向归档视频", 409);

    // 用生成时冻结的参数重新核验。没有 h3ExecutionContract 的日志本就没有规格门槛，
    // inspectH3Result 直接原样返回，等于只重放结果回写。
    const task = receiptTask(db, log);
    const params = task?.params && Object.keys(record(task.params)).length ? task.params : log.params;
    const checked = await inspectH3Result({ media: [output] }, params, stores.media);
    const specification = record(record(checked).specification);
    if (specification.status === "mismatch") throw new VideoReprocessFailure(
        "SPEC_STILL_MISMATCH",
        `重新核验后规格仍不符：${String(specification.issues || [])}；需要按规格修正输入后重新生成，重跑后处理不会改变媒体尺寸`,
        409,
        { storageKey, specification: { measured: specification.measured, expected: specification.expected, issues: specification.issues } },
    );
    if (specification.status === "unverified") throw new VideoReprocessFailure(
        "MEDIA_UNVERIFIABLE",
        `重新核验未能读取媒体：${String(specification.issues || [])}；修好 ffprobe/媒体路径后再重试`,
        409,
        { storageKey, issues: specification.issues },
    );

    const commits: CanvasCommit[] = [];
    let revision: number;
    let updatedLog: GenerationLog;
    db.db.exec("BEGIN IMMEDIATE");
    try {
        // Re-resolve the original attempt under the same lock as both writes.
        const current = findReprocessableVideo(deps, episodeId, segmentId);
        if (current.log.id !== log.id || current.log.runtimeTaskId !== log.runtimeTaskId || current.storageKey !== storageKey
            || current.nodeId !== nodeId || current.projectId !== projectId)
            throw new VideoReprocessFailure("REPROCESS_TARGET_CHANGED", "视频尝试已变化，请刷新后再操作", 409);
        if (current.alreadyReady) {
            const response = alreadyReady(db, current);
            db.db.exec("COMMIT");
            return response;
        }
        const project = db.getCanvasProject(projectId)!;
        if (current.log.updatedAt !== log.updatedAt || selectedInput(db, current, project) !== baseline)
            throw new VideoReprocessFailure("REPROCESS_TARGET_CHANGED", "核验期间本段输入或回执已变化，未替换当前视频", 409);
        const target = clipOf(project, { owner: { kind: "episode", id: episodeId }, segmentId, nodeId })!;
        const previousResults = Array.isArray(target.clip.results) ? target.clip.results.map(record) : [];
        const existing = previousResults.find(item => item.generationLogId === log.id && item.storageKey === storageKey);
        const result = { name: `Clip ${target.index + 1}`, ...existing, ...output,
            ...(log.runtimeTaskId ? { taskId: log.runtimeTaskId } : {}), generationLogId: log.id };
        const results = [...previousResults.filter(item => !(item.generationLogId === log.id && item.storageKey === storageKey)), result];
        const committed = db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), [{
            type: "update_h3_segment", nodeId, segmentId,
            patch: { result: `/media/${encodeURIComponent(storageKey)}`, resultStorageKey: storageKey, results,
                status: "success", progress: 1, runtimeTaskId: "", parentTaskId: "", errorDetails: "", firstPassReady: false },
        }], {
            runtimeWrite: true, withinTransaction: true, deferredCommits: commits, strictRevision: true,
            operationId: `reprocess-video:${crypto.randomUUID()}`, source: { kind: "system", label: "video-reprocess", episodeId, segmentId },
        });
        updatedLog = db.updateGenerationLog(log.id, { status: "success", error: "",
            outputs: log.outputs.map(item => item === output && Object.keys(specification).length ? { ...item, specification } : item) });
        revision = Number(committed.revision);
        db.db.exec("COMMIT");
    } catch (error) { db.db.exec("ROLLBACK"); throw error; }
    commits.forEach(commit => db.notifyCanvasCommit(commit));
    events?.publish({ type: "generation-log.updated", entityId: updatedLog.id, payload: updatedLog });

    return {
        ok: true as const,
        reprocessed: true as const,
        alreadyReady: false as const,
        code: "REPROCESSED",
        message: "已重新核验并回写已生成的视频，未重新生成、未扣费",
        episodeId, segmentId, projectId, nodeId,
        storageKey,
        generationLogId: log.id,
        revision,
        ...(Object.keys(specification).length ? { specification } : {}),
    };
}

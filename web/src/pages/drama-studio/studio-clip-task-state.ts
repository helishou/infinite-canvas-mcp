/**
 * 段卡状态单一派生源（与底部计数共用同一份 canvas 任务真值）。
 *
 * 背景（第4集实测）：画布 Clip.status 会残留 `loading`（子任务终态后回写未跟上），
 * 后端 segment.state.videoStatus 又直接由该 status 映射，于是卡片长期停在
 * 「生成中」且显示「停止生成」，点停时后端却找不到对应 running 任务。
 * 修法：以该 canvas clip 最新子任务（canvas-video）的终态/活动态为准，
 * 覆盖陈旧的 Clip.status；查不到任何子任务且任务表已完整拉到时，
 * `loading` 一律降级为终态，不再冒充生成中。
 *
 * 任务的 segmentId 是画布 clip id（clip-xxx），不是制作稿段 id（SEG_xxx）；
 * 两者靠 clipMedia.targetId 桥接，派生在本模块只认 canvas clip id。
 */

export type CanvasTaskLite = {
    id: string;
    projectId?: string;
    kind?: string;
    status?: string;
    segmentId?: string;
    nodeId?: string;
    parentTaskId?: string;
    params?: { waitReason?: unknown };
    updatedAt?: string;
    createdAt?: string;
};

export type ClipTaskEntry = {
    taskId: string;
    status: string;
    /** canvas clip id（任务的 segmentId）。 */
    segmentId: string;
    nodeId?: string;
    parentTaskId?: string;
    waitReason?: string;
    updatedAt: string;
    createdAt?: string;
};

export type ClipTaskIndex = {
    byTaskId: Map<string, CanvasTaskLite>;
    /** (node, canvas Clip) → 最新子任务。旧无 nodeId 行只在本画布内可唯一识别时使用。 */
    latestByLocation: Map<string, ClipTaskEntry>;
    latestWithoutNode: Map<string, ClipTaskEntry>;
    runningChildren: ClipTaskEntry[];
    queuedChildren: ClipTaskEntry[];
    activeParents: Array<{ taskId: string; status: "queued" | "running" | "awaiting_confirmation"; createdAt?: string }>;
};

const ACTIVE_CHILD = new Set(["queued", "running", "awaiting_confirmation"]);

function taskTime(task: CanvasTaskLite): string {
    return String(task.updatedAt || task.createdAt || "");
}

/** 父任务 canvas-h3-run 本身不绑单段语义（仅在没有在途子任务时显示等待），不进逐段最新态。 */
export function buildClipTaskIndex(tasks: readonly CanvasTaskLite[]): ClipTaskIndex {
    const byTaskId = new Map(tasks.map(task => [task.id, task]));
    const latestByLocation = new Map<string, ClipTaskEntry>();
    const latestWithoutNode = new Map<string, ClipTaskEntry>();
    const runningChildren: ClipTaskEntry[] = [];
    const queuedChildren: ClipTaskEntry[] = [];
    const activeParents: ClipTaskIndex["activeParents"] = [];
    for (const task of tasks) {
        const status = String(task.status || "").toLowerCase();
        if (String(task.kind || "") === "canvas-h3-run") {
            if (status === "running" || status === "queued" || status === "awaiting_confirmation") {
                activeParents.push({ taskId: String(task.id), status, createdAt: task.createdAt });
            }
            continue;
        }
        // Other job types can carry the same segmentId (e.g. prompt writing).
        // Only a video child may override a Clip status or count as video work.
        if (task.kind !== "canvas-video") continue;
        const segmentId = String(task.segmentId || "").trim();
        if (!segmentId) continue;
        const entry: ClipTaskEntry = {
            taskId: String(task.id),
            status,
            segmentId,
            nodeId: String(task.nodeId || "").trim() || undefined,
            parentTaskId: task.parentTaskId ? String(task.parentTaskId) : undefined,
            waitReason: typeof task.params?.waitReason === "string" ? task.params.waitReason.trim() || undefined : undefined,
            updatedAt: taskTime(task),
            createdAt: task.createdAt,
        };
        const nodeId = String(task.nodeId || "").trim();
        const index = nodeId ? latestByLocation : latestWithoutNode;
        const key = nodeId ? JSON.stringify([nodeId, segmentId]) : segmentId;
        const prev = index.get(key);
        // 最新一条为准；同时间戳优先活动态（刚派发未落 updatedAt 的子任务不能被终态旧条盖掉）。
        if (!prev || entry.updatedAt > prev.updatedAt
            || (entry.updatedAt === prev.updatedAt && ACTIVE_CHILD.has(entry.status) && !ACTIVE_CHILD.has(prev.status))) {
            index.set(key, entry);
        }
        if (status === "running" || status === "awaiting_confirmation") runningChildren.push(entry);
        else if (status === "queued" || status === "pending") queuedChildren.push(entry);
    }
    return { byTaskId, latestByLocation, latestWithoutNode, runningChildren, queuedChildren, activeParents };
}

export function findLatestClipTask(index: ClipTaskIndex | null, nodeId: string | undefined, segmentId: string, unique: boolean) {
    const exact = nodeId ? index?.latestByLocation.get(JSON.stringify([nodeId, segmentId])) : undefined;
    return exact ?? (unique ? index?.latestWithoutNode.get(segmentId) : undefined);
}

/** The live attachment or the backend's exact verified receipt is authority.
 * Updating an old task later cannot steal a Clip. A finished parent dominates
 * its detached/late child, and a planned sibling may be queued, never running. */
export function resolveCurrentClipTask(index: ClipTaskIndex | null, current: {
    id: string; nodeId?: string; projectId?: string;
    attachedTaskId?: string; attachedParentId?: string;
    serverTaskId?: string; serverParentId?: string; serverStatus?: string; serverWaitReason?: string;
}, lookupComplete = false) {
    const get = (id?: string) => {
        const task = id ? index?.byTaskId.get(id) : undefined;
        return task && (!task.projectId || task.projectId === current.projectId) ? task : undefined;
    };
    const exactChild = (task?: CanvasTaskLite) => task?.kind === "canvas-video"
        && task.nodeId === current.nodeId && task.segmentId === current.id;
    const exactParent = (task?: CanvasTaskLite) => task?.kind === "canvas-h3-run";
    const direct = get(current.attachedTaskId);
    const parentId = current.attachedParentId || (exactParent(direct) ? direct?.id : undefined);
    const parent = get(parentId);
    const serverId = current.serverTaskId;
    const server = get(serverId);
    // A newer attachment supersedes a server snapshot from an earlier run.
    const matchesServer = !current.attachedTaskId && !current.attachedParentId
        || serverId === current.attachedTaskId || serverId === parentId || current.serverParentId === parentId && !!parentId;
    const serverKnown = !!serverId && matchesServer;
    const child = exactChild(direct) && (!parentId || direct?.parentTaskId === parentId) ? direct
        : serverKnown && exactChild(server) && (!parentId || server?.parentTaskId === parentId) ? server : undefined;
    const owner = exactParent(parent) && (!direct || exactParent(direct) || exactChild(direct)) ? parent
        : serverKnown && exactParent(server) ? server
        : serverKnown && exactParent(get(current.serverParentId)) ? get(current.serverParentId) : undefined;
    if (owner && !ACTIVE_CHILD.has(String(owner.status))) {
        return { taskId: owner.id, parentTaskId: owner.id, status: String(owner.status || "") };
    }
    const task = child || owner;
    if (!task) {
        // Server proof remains useful while a partial task listing is loading.
        if (serverKnown && !lookupComplete && current.serverStatus)
            return { taskId: serverId, parentTaskId: current.serverParentId, status: current.serverStatus, waitReason: current.serverWaitReason };
        return undefined;
    }
    const status = String(task.status || "");
    const waitReason = typeof task.params?.waitReason === "string" ? task.params.waitReason.trim() || undefined
        : serverKnown && task.id === serverId ? current.serverWaitReason : undefined;
    const waiting = Boolean(waitReason) || status === "awaiting_confirmation"
        || (!current.attachedTaskId && !current.attachedParentId && !child && current.serverStatus === "queued");
    return {
        taskId: task.id, parentTaskId: child?.parentTaskId || owner?.id,
        status: ACTIVE_CHILD.has(status) && waiting ? "queued"
            : status === "succeeded" && owner && ACTIVE_CHILD.has(String(owner.status)) ? "queued" : status,
        waitReason: status === "awaiting_confirmation" ? "等待确认生成结果" : waitReason,
        createdAt: task.createdAt,
    };
}

export type StudioVideoQueueJob = { jobId: string; stopVersion?: string; status: string; waitReason?: string; waitKind?: string; runtimeTaskId?: string };

/** 已暂停排队的段不属于执行中：封面与状态徽标不得再转圈，只保留静态暂停提示。 */
export const isPausedVideoQueueJob = (job: { waitKind?: string } | undefined): boolean => job?.waitKind === "paused";

/** Match the formal scheduler row to the exact current binding, never by ordinal. */
export function currentStudioVideoJob(rows: readonly Record<string, unknown>[], current: {
    episodeId?: string; projectId?: string; targetId?: string; nodeId?: string; id: string;
    canvasTaskId?: string; canvasTaskParentId?: string; canvasTaskStatus?: string; canvasTaskWaitReason?: string;
    terminalTaskIds?: readonly string[];
}): StudioVideoQueueJob | undefined {
    const matches = rows.filter(row => row.episodeId === current.episodeId && row.segmentId === current.targetId
        && (row.stage === "video" || row.stage === "segment_video") && typeof row.jobId === "string"
        && (row.status === "queued" || row.status === "running")
        && row.canvasProjectId === current.projectId && row.canvasNodeId === current.nodeId && row.canvasSegmentId === current.id);
    if (matches.length !== 1) return undefined;
    const row = matches[0];
    const receipt = typeof row.runtimeTaskId === "string" ? row.runtimeTaskId : undefined;
    if (receipt && current.terminalTaskIds?.includes(receipt)) return;
    if (receipt && (receipt === current.canvasTaskId || receipt === current.canvasTaskParentId)
        && current.canvasTaskStatus && !BUSY_CLIP_STATUSES.has(current.canvasTaskStatus)) return;
    if (receipt && current.canvasTaskId && BUSY_CLIP_STATUSES.has(String(current.canvasTaskStatus))
        && receipt !== current.canvasTaskId && receipt !== current.canvasTaskParentId) return;
    const sameTask = receipt && (receipt === current.canvasTaskId || receipt === current.canvasTaskParentId);
    const liveStatus = sameTask ? current.canvasTaskStatus : undefined;
    const liveWait = sameTask ? current.canvasTaskWaitReason : undefined;
    // A real wait on a task is more current than a cached channel blocker;
    // separate scheduler holds still count as waiting until dispatch is proven.
    const rowWait = typeof row.waitKind === "string" && row.waitKind !== "channel" ? row.waitKind : undefined;
    return {
        jobId: String(row.jobId), stopVersion: !row.sharedVideoParent && typeof row.stopVersion === "string" ? row.stopVersion : undefined,
        status: liveStatus && BUSY_CLIP_STATUSES.has(liveStatus) ? liveStatus : row.waitKind || row.status === "queued" ? "queued" : "running",
        waitReason: liveWait || (!sameTask || rowWait ? typeof row.waitReason === "string" ? row.waitReason : undefined : undefined),
        waitKind: liveWait ? "channel" : sameTask ? rowWait : typeof row.waitKind === "string" ? row.waitKind : undefined, runtimeTaskId: receipt,
    };
}

/** Reconcile a current episode's pipeline rows against the same Clip receipt
 * used by its card. A cached derived row is not an actual live scheduler job. */
export function projectStudioQueueRows<T extends Record<string, unknown>>(rows: readonly T[] | undefined, clips: readonly {
    episodeId?: string; targetId?: string; projectId?: string; nodeId?: string; id: string;
    canvasTaskId?: string; canvasTaskParentId?: string; canvasTaskStatus?: string;
    pipelineVideoJob?: StudioVideoQueueJob;
}[], index: ClipTaskIndex | null): T[] {
    return (rows || []).flatMap(row => {
        if ((row.stage !== "video" && row.stage !== "segment_video") || !ACTIVE_CHILD.has(String(row.status))) return [row];
        const clip = clips.find(clip => clip.episodeId === row.episodeId && clip.targetId === row.segmentId);
        if (!clip) return [row]; // Another episode's row is not ours.
        const receipt = typeof row.runtimeTaskId === "string" ? row.runtimeTaskId : "";
        const task = receipt ? index?.byTaskId.get(receipt) : undefined;
        if (clip.pipelineVideoJob && clip.pipelineVideoJob.jobId === row.jobId) {
            const job = clip.pipelineVideoJob;
            return [{ ...row, status: job.status, waitKind: job.waitKind || null, waitReason: job.waitReason || null,
                runtimeTaskId: job.runtimeTaskId || row.runtimeTaskId } as T];
        }
        // Do not attribute an old attempt to a newer physical Clip. Keep the
        // real job identity for recovery, but label its terminal receipt.
        if (task && ["succeeded","cancelled","failed"].includes(String(task.status))
            && (!row.jobId || row.canvasProjectId === clip.projectId && row.canvasNodeId === clip.nodeId && row.canvasSegmentId === clip.id)) {
            return [{ ...row, status: task.status, error: task.status === "failed" ? row.error : null, waitKind: null, waitReason: null } as T];
        }
        if (!row.jobId && receipt && receipt !== clip.canvasTaskId && receipt !== clip.canvasTaskParentId) return [];
        if (!row.jobId && clip.canvasTaskId && ACTIVE_CHILD.has(String(clip.canvasTaskStatus))) {
            // Parent and child of one current execution are one visible row.
            // Actual segment rows have their own stable formal ID/receipt.
            const status = clip.canvasTaskStatus!;
            return [{ ...row, status, runtimeTaskId: clip.canvasTaskId,
                waitReason: status === "queued" ? row.waitReason : null, waitKind: status === "queued" ? row.waitKind : null } as T];
        }
        return [row];
    });
}

/** Queue supplement only contains currently attached Clip executions. */
export function scopeClipTaskIndex(index: ClipTaskIndex | null, clips: readonly {
    id: string; nodeId?: string; canvasTaskId?: string; canvasTaskParentId?: string; canvasTaskStatus?: string;
    canvasTaskWaitReason?: string;
}[]): ClipTaskIndex | null {
    if (!index) return null;
    const runningChildren: ClipTaskEntry[] = [], queuedChildren: ClipTaskEntry[] = [];
    const seen = new Set<string>();
    for (const clip of clips) {
        const status = String(clip.canvasTaskStatus || ""), id = clip.canvasTaskId;
        if (!id || !ACTIVE_CHILD.has(status) || seen.has(id)) continue;
        seen.add(id);
        const raw = index.byTaskId.get(id);
        if (!raw) continue;
        const entry: ClipTaskEntry = { taskId: id, status, segmentId: clip.id, nodeId: clip.nodeId,
            parentTaskId: clip.canvasTaskParentId, waitReason: clip.canvasTaskWaitReason,
            updatedAt: taskTime(raw), createdAt: raw.createdAt };
        // A parent waiting on more than one Clip is one batch receipt, not
        // several independent generation submissions.
        if (raw.kind === "canvas-h3-run") continue;
        (status === "running" ? runningChildren : queuedChildren).push(entry);
    }
    return { ...index, runningChildren, queuedChildren };
}

export const BUSY_CLIP_STATUSES = new Set(["queued", "running", "loading", "awaiting_confirmation", "pending", "generating"]);

/**
 * 单段有效状态：最新子任务态优先于画布 Clip.status。
 * - 子任务 queued/running/awaiting_confirmation → 活动态；
 * - succeeded → success（inputOutdated 时 stale，与后端 deriveVideoStatus 同口径）；
 * - failed → error；cancelled → cancelled；
 * - 任务表完整（taskLookupComplete）且该段无任何子任务、Clip.status 却停在忙碌态
 *   → 已是陈旧残留：有真实视频产物降级 success，否则 idle（待生成由上层文案分支处理）；
 * - 其余回落 Clip.status（无任务真值时的历史兼容）。
 */
export function resolveEffectiveClipStatus(input: {
    clipStatus?: string;
    taskStatus?: string;
    inputOutdated?: boolean;
    hasVideo?: boolean;
    taskLookupComplete?: boolean;
}): string {
    const taskStatus = String(input.taskStatus || "").toLowerCase();
    const clipStatus = String(input.clipStatus || "").toLowerCase();
    if (taskStatus === "queued" || taskStatus === "pending") return "queued";
    if (taskStatus === "running" || taskStatus === "awaiting_confirmation") return "running";
    if (taskStatus === "succeeded" || taskStatus === "success") return input.inputOutdated ? "stale" : "success";
    if (taskStatus === "failed" || taskStatus === "error") return "error";
    if (taskStatus === "cancelled" || taskStatus === "canceled") return "cancelled";
    if (input.taskLookupComplete && BUSY_CLIP_STATUSES.has(clipStatus)) {
        return input.hasVideo ? "success" : "idle";
    }
    return clipStatus;
}

type QueueReceipt = { runtimeTaskId?: unknown; status?: unknown };
export type CanvasQueueEntry = {
    taskId: string;
    status: "queued" | "running";
    segmentId?: string;
    nodeId?: string;
    kind: "video" | "parent";
    createdAt?: string;
    waitReason?: string;
    waitKind?: string;
};

export function segmentNumberForTarget(targetId: unknown, orderedTargetIds: readonly unknown[]): number | undefined {
    if (typeof targetId !== "string" || !targetId) return undefined;
    const index = orderedTargetIds.findIndex(id => id === targetId);
    return index < 0 ? undefined : index + 1;
}

/** Reconcile the pipeline's per-segment projection with the current canvas Clip task. */
export function reconcileSegmentVideoRows<T extends { segmentId?: unknown; stage?: unknown; status?: unknown; runtimeTaskId?: unknown }>(
    rows: readonly T[], clips: readonly { targetId?: unknown; canvasTaskId?: unknown; canvasTaskStatus?: unknown; errorDetails?: unknown }[],
): T[] {
    const clipByTarget = new Map(clips.filter(clip => clip.targetId).map(clip => [String(clip.targetId), clip]));
    return rows.flatMap(row => {
        if (String(row.stage || "") !== "video") return [row];
        const clip = clipByTarget.get(String(row.segmentId || ""));
        if (!clip) return [row];
        const status = String(clip?.canvasTaskStatus || "").toLowerCase();
        const knownStatus = ["queued", "running", "awaiting_confirmation", "succeeded", "failed", "cancelled"].includes(status);
        if (["queued", "running", "awaiting_confirmation"].includes(status)) return [];
        const error = typeof clip.errorDetails === "string" ? clip.errorDetails.trim() : "";
        if (!knownStatus && !error) return [row];
        return [{
            ...row,
            ...(knownStatus ? { status } : {}),
            ...(clip.canvasTaskId ? { runtimeTaskId: clip.canvasTaskId } : {}),
            ...(knownStatus && status !== "failed" && status !== "error" ? { error: "" } : error ? { error } : {}),
        } as T];
    });
}

/** Both the counter and queue render this same set of otherwise unlisted exact receipts. */
export function supplementalCanvasQueue(index: ClipTaskIndex | null | undefined,
    pipelineJobs: readonly QueueReceipt[]): CanvasQueueEntry[] {
    if (!index) return [];
    const represented = new Set(pipelineJobs.map(job => String(job.runtimeTaskId || "")).filter(Boolean));
    const children = [...index.runningChildren, ...index.queuedChildren];
    const parentsWithActiveChild = new Set(children.map(child => child.parentTaskId));
    const rows: CanvasQueueEntry[] = [];
    for (const child of children) {
        if (!child.taskId || represented.has(child.taskId) || (child.parentTaskId && represented.has(child.parentTaskId))) continue;
        represented.add(child.taskId);
        const queued = child.status !== "running" || Boolean(child.waitReason);
        rows.push({
            taskId: child.taskId, kind: "video", segmentId: child.segmentId, nodeId: child.nodeId, createdAt: child.createdAt,
            status: queued ? "queued" : "running",
            waitKind: child.status === "awaiting_confirmation" ? "verification" : child.waitReason ? "channel" : queued ? "dispatch" : undefined,
            waitReason: child.status === "awaiting_confirmation" ? "等待执行器确认原请求结果"
                : child.waitReason || (queued ? "视频尚未开始执行" : undefined),
        });
    }
    for (const parent of index.activeParents) {
        if (!parent.taskId || represented.has(parent.taskId)
            || parentsWithActiveChild.has(parent.taskId)) continue;
        represented.add(parent.taskId);
        rows.push({
            ...parent, kind: "parent", status: "queued",
            waitKind: parent.status === "awaiting_confirmation" ? "input" : "dispatch",
            waitReason: parent.status === "awaiting_confirmation" ? "一采结果等待确认，请在 H3 制作台选择下一步" : parent.status === "queued" ? "H3 批次等待派发" : "尚无在途段视频，等待派发或结果回写",
        });
    }
    return rows;
}

/** 状态 pill 颜色只由 tone 决定：同 tone 同色（busy=蓝，blocked/stale=黄，禁止同文案两种颜色）。 */
export function segmentPillToneClass(tone: string): string {
    if (tone === "ready") return "bg-emerald-500/10 text-emerald-500";
    if (tone === "failed") return "bg-rose-500/10 text-rose-500";
    if (tone === "review") return "bg-violet-500/15 text-violet-700 dark:text-violet-300";
    if (tone === "busy") return "bg-sky-500/10 text-sky-500";
    if (tone === "blocked" || tone === "stale") return "bg-amber-500/10 text-amber-500";
    return "bg-muted text-muted-foreground";
}

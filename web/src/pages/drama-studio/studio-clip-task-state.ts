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
    kind?: string;
    status?: string;
    segmentId?: string;
    nodeId?: string;
    parentTaskId?: string;
    updatedAt?: string;
    createdAt?: string;
};

export type ClipTaskEntry = {
    taskId: string;
    status: string;
    /** canvas clip id（任务的 segmentId）。 */
    segmentId: string;
    parentTaskId?: string;
    updatedAt: string;
};

export type ClipTaskIndex = {
    /** (node, canvas Clip) → 最新子任务。旧无 nodeId 行只在本画布内可唯一识别时使用。 */
    latestByLocation: Map<string, ClipTaskEntry>;
    latestWithoutNode: Map<string, ClipTaskEntry>;
    runningChildren: ClipTaskEntry[];
    queuedChildren: ClipTaskEntry[];
    runningParentIds: string[];
};

const ACTIVE_CHILD = new Set(["queued", "running", "awaiting_confirmation"]);

function taskTime(task: CanvasTaskLite): string {
    return String(task.updatedAt || task.createdAt || "");
}

/** 父任务 canvas-h3-run 本身不绑单段语义（只做 running 计数兜底），不进逐段最新态。 */
export function buildClipTaskIndex(tasks: readonly CanvasTaskLite[]): ClipTaskIndex {
    const latestByLocation = new Map<string, ClipTaskEntry>();
    const latestWithoutNode = new Map<string, ClipTaskEntry>();
    const runningChildren: ClipTaskEntry[] = [];
    const queuedChildren: ClipTaskEntry[] = [];
    const runningParentIds: string[] = [];
    for (const task of tasks) {
        const status = String(task.status || "").toLowerCase();
        if (String(task.kind || "") === "canvas-h3-run") {
            if (status === "running" || status === "queued") runningParentIds.push(String(task.id));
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
            parentTaskId: task.parentTaskId ? String(task.parentTaskId) : undefined,
            updatedAt: taskTime(task),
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
    return { latestByLocation, latestWithoutNode, runningChildren, queuedChildren, runningParentIds };
}

export function findLatestClipTask(index: ClipTaskIndex | null, nodeId: string | undefined, segmentId: string, unique: boolean) {
    const exact = nodeId ? index?.latestByLocation.get(JSON.stringify([nodeId, segmentId])) : undefined;
    return exact ?? (unique ? index?.latestWithoutNode.get(segmentId) : undefined);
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

/** 底部栏计数：pipeline jobCounts 为主源，canvas 活动子任务补差（按 runtimeTaskId 去重），永不读不到就报 0。 */
export function deriveStudioBottomCounts(input: {
    pipelineRunning?: number;
    pipelineQueued?: number;
    pipelineSucceeded?: number;
    /** pipeline 侧已计入的 running 运行时任务 id（segmentJobs[].runtimeTaskId 等）。 */
    pipelineRunningTaskIds?: Iterable<string>;
    pipelineQueuedTaskIds?: Iterable<string>;
    canvasRunningChildIds?: Iterable<string>;
    canvasQueuedChildIds?: Iterable<string>;
    canvasRunningParentCount?: number;
}): { running: number; queued: number; succeeded: number } {
    const countedRunning = new Set([...(input.pipelineRunningTaskIds || [])].map(String).filter(Boolean));
    const countedQueued = new Set([...(input.pipelineQueuedTaskIds || [])].map(String).filter(Boolean));
    let running = Number(input.pipelineRunning || 0);
    for (const id of input.canvasRunningChildIds || []) {
        if (id && !countedRunning.has(String(id))) running += 1;
    }
    // 父任务在跑但子任务尚未创建/刚终态交接的间隙：至少计 1（父任务本身）。
    if (running === 0 && Number(input.canvasRunningParentCount || 0) > 0) running = 1;
    let queued = Number(input.pipelineQueued || 0);
    for (const id of input.canvasQueuedChildIds || []) {
        if (id && !countedQueued.has(String(id))) queued += 1;
    }
    return { running, queued, succeeded: Number(input.pipelineSucceeded || 0) };
}

/** 状态 pill 颜色只由 tone 决定：同 tone 同色（busy=蓝，blocked/stale=黄，禁止同文案两种颜色）。 */
export function segmentPillToneClass(tone: string): string {
    if (tone === "ready") return "bg-emerald-500/10 text-emerald-500";
    if (tone === "failed") return "bg-rose-500/10 text-rose-500";
    if (tone === "busy") return "bg-sky-500/10 text-sky-500";
    if (tone === "blocked" || tone === "stale") return "bg-amber-500/10 text-amber-500";
    return "bg-muted text-muted-foreground";
}

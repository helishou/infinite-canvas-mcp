import { studioQueueWaitKind } from "./studio-queue-wait";
import type { DramaPipelineStatus } from "@/services/backend-api";
import { supplementalCanvasQueue, type ClipTaskIndex } from "./studio-clip-task-state";

export type GenesisChapterTruth = { count: number; wordCount?: number };

export type PipelineRequest = {
    action: "开始制作" | "继续制作" | "暂停";
    state: "submitting" | "accepted" | "unknown" | "rejected";
    error?: string;
};

export type StudioGenesisInput = {
    progress: StudioProgress;
    chapterTruth: GenesisChapterTruth | null;
    episodeCount: number;
    firstSampleReady: boolean;
};

type StepState = "idle" | "active" | "queued" | "done" | "failed" | "paused" | "cancelled";
export type GenesisStep = {
    key: "read" | "bible" | "adapt" | "sample";
    label: string;
    state: StepState;
};

type StudioProgress = {
    state: StepState | "checking" | "draft" | "accepted" | "submitting" | "unavailable" | "ready";
    label: string;
    heading: string;
    description: string;
    bible: StepState;
    plan: StepState;
    failedJobId?: string;
};

export function formatGenesisCount(value: number): string {
    if (!Number.isFinite(value) || value < 0) return "0";
    if (value >= 10_000) return `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1)}万`;
    return Math.floor(value).toLocaleString("zh-CN");
}

export function studioCanvasQueue(pipeline: DramaPipelineStatus | null, clips?: ClipTaskIndex | null) {
    const jobs = [...(pipeline?.jobs || []), ...(pipeline?.segmentJobs || [])];
    return supplementalCanvasQueue(clips, jobs.filter(job => job.status === "running" || job.status === "queued"));
}

// 与页脚共用同一口径：正式作业 + 尚未计入的画布任务。旧后端没有 jobCounts 时才从作业明细计数。
export function studioProgressCounts(pipeline: DramaPipelineStatus | null, clips?: ClipTaskIndex | null, original?: DramaPipelineStatus | null) {
    const additional = studioCanvasQueue(pipeline, clips);
    if (!additional.length && (!pipeline?.ok || (!pipeline.jobCounts && !pipeline.jobs && !pipeline.segmentJobs))) return null;
    const jobs = [...(pipeline?.jobs || []), ...(pipeline?.segmentJobs || [])];
    const running = jobs.filter(job => job.status === "running");
    const queued = jobs.filter(job => job.status === "queued");
    // Keep backend totals when history/scope truncates the list. Only a counted real
    // job can move from the running bucket; derived segment history has no jobId.
    const delta = { running: 0, queued: 0, succeeded: 0 };
    if (pipeline?.jobCounts && original?.segmentJobs) {
        const byJob = new Map((pipeline.segmentJobs || []).filter(row => row.jobId).map(row => [row.jobId,row]));
        for (const row of original.segmentJobs) {
            const current = byJob.get(row.jobId);
            if (!row.jobId || !current || current.status === row.status) continue;
            if (row.status === "running" || row.status === "queued" || row.status === "succeeded") delta[row.status]--;
            if (current.status === "running" || current.status === "queued" || current.status === "succeeded") delta[current.status]++;
        }
    }
    const observed = (pipeline?.jobCounts ? [
        ...(pipeline.jobs || []), ...(pipeline.segmentJobs || []).filter(job => job.jobId),
    ] : jobs).filter(job => job.status === "running" && studioQueueWaitKind(job)).length;
    const waiting = Math.min(Math.max(0, (pipeline?.jobCounts?.running ?? running.length) + delta.running), observed);
    return {
        running: Math.max(0, (pipeline?.jobCounts?.running ?? running.length) + delta.running - waiting) + additional.filter(job => job.status === "running").length,
        queued: Math.max(0, (pipeline?.jobCounts?.queued ?? queued.length) + delta.queued) + waiting + (pipeline?.jobCounts?.historicalVerificationFailures ?? jobs.filter(job => job.status === "failed" && studioQueueWaitKind(job) === "verification").length) + additional.filter(job => job.status === "queued").length,
        succeeded: Math.max(0, (pipeline?.jobCounts?.succeeded ?? jobs.filter(job => job.status === "succeeded").length) + delta.succeeded),
    };
}

function stageState(job: Record<string, unknown> | undefined, paused: boolean): StepState {
    switch (job?.status) {
        case "succeeded": return "done";
        case "failed": return "failed";
        case "cancelled": case "canceled": return "cancelled";
        case "queued": return paused ? "paused" : "queued";
        case "running": return paused ? "paused" : studioQueueWaitKind(job) ? "queued" : "active";
        default: return "idle";
    }
}

/** 流水线 running 只表示允许调度；只有真实 running 作业可以显示执行动画。 */
export function deriveStudioProgress(input: {
    pipeline: DramaPipelineStatus | null;
    counts: ReturnType<typeof studioProgressCounts>;
    unavailable: boolean;
    request?: PipelineRequest;
    pauseReason?: string;
    awaitingMedia?: boolean;
    completed?: boolean;
}): StudioProgress {
    const { pipeline, counts, request } = input;
    const state = pipeline?.pipelineState ?? pipeline?.pipeline?.status;
    const paused = state === "paused" || pipeline?.pause?.paused === true;
    const job = (stage: string) => pipeline?.jobs?.find(row => !row.episodeId && row.stage === stage);
    const bible = job("bible");
    const plan = job("plan");
    const steps = { bible: stageState(bible, paused), plan: stageState(plan, paused) };
    const idle = { bible: "idle", plan: "idle" } as const;
    const show = (status: StudioProgress["state"], label: string, heading: string, description: string): StudioProgress =>
        ({ ...steps, state: status, label, heading, description });

    if (request?.state === "submitting") {
        return { ...show("submitting", "提交中", `正在提交“${request.action}”`, "等待后台确认。"), ...idle };
    }
    if (input.unavailable || (pipeline && (!pipeline.ok || !state))) {
        const receipt = request?.state === "accepted" ? `后台已受理“${request.action}”。`
            : request?.state === "unknown" ? `“${request.action}”是否成功尚未确认。` : "";
        return { ...show("unavailable", "状态不可用", "暂时无法确认制作进度", `${receipt}请检查后台连接并刷新状态，避免重复提交。`), ...idle };
    }
    if (request?.state === "accepted" || request?.state === "unknown") {
        const accepted = request.state === "accepted";
        return { ...show("checking", accepted ? "已受理" : "核对中",
            accepted ? `后台已受理“${request.action}”` : "尚未收到操作回执", "正在核对最新作业状态，请勿重复提交。"), ...idle };
    }
    if (!pipeline) return show("checking", "查询中", "正在查询制作状态", "等待后台返回调度记录。");
    if (paused) return show("paused", "已暂停", "制作已暂停",
        input.pauseReason || "已停止派发新作业。点击“继续制作”即可恢复。");
    if (input.awaitingMedia) return show("ready", "剧本就绪 · 待放行素材", "等待素材放行", "放行后才能生成素材。");

    const phases = [
        { name: "作品圣经", verb: "建立作品圣经", job: bible, status: steps.bible },
        { name: "分集规划", verb: "规划分集", job: plan, status: steps.plan },
    ];
    const active = phases.find(p => p.status === "active");
    if (active) return show("active", `${active.name}执行中`, `正在${active.verb}`, "展开底部队列可查看作业详情。");
    // When the backend provides the classified summary, parked running receipts
    // are not executing work. Retain legacy row counts only for older servers.
    const execution = pipeline.executionSummary;
    const supplementalRunning = pipeline.jobCounts ? Math.max(0, (counts?.running ?? 0) - pipeline.jobCounts.running) : 0;
    const executing = execution ? execution.executing + supplementalRunning : counts?.running ?? 0;
    if (executing) return show("active", "制作中", `${executing} 项作业运行中`, "展开底部队列可查看作业详情。");

    const queued = phases.find(p => p.status === "queued");
    if (queued) return show("queued", `${queued.name}排队中`, `${queued.name}排队中`,
        String(queued.job?.waitReason || "作业已入队，等待后台调度。"));
    if (counts?.queued || (execution && (execution.needsVerification || execution.restoring))) {
        const summary = execution;
        if (summary && !summary.dispatchable && !summary.executing) {
            if (summary.restoring) return show("queued", "正在恢复", `${summary.restoring} 项已取得原任务产物`, "正在补写制作记录，不会重复生成。");
            if (summary.needsVerification) return show("queued", "待核实", `${summary.needsVerification} 项作业待核实`, "保留原任务与成片，核对后自动推进。");
            if (summary.waitingResource) return show("queued", "等待资源", `${summary.waitingResource} 项等待资源`, "资源可用后自动提交。");
            if (summary.waitingInput || summary.waitingUpstream) return show("queued", "制作受阻", "等待制作前置条件", "展开底部队列查看具体阻塞。");
            if (summary.outsideScope) return show("queued", "不在本轮范围", `${summary.outsideScope} 项不在当前授权范围`, "可在更多操作中选择继续整剧。");
        }
        return show("queued", "等待中", `${counts?.queued ?? 0} 项作业等待中`, "展开底部队列可查看等待原因。");
    }

    const failed = phases.find(p => p.status === "failed");
    if (failed) return {
        ...show("failed", `${failed.name}失败`, `${failed.name}失败`,
            String(failed.job?.error || "作业未完成，请查看失败详情。")),
        failedJobId: typeof failed.job?.id === "string" ? failed.job.id : undefined,
    };
    if ((pipeline?.jobCounts?.currentFailed ?? Math.max(0, (pipeline?.jobCounts?.failed ?? 0) - (pipeline?.jobCounts?.historicalVerificationFailures ?? 0) - (pipeline?.jobCounts?.historicalSegmentFailures ?? 0))) > 0 || pipeline.jobs?.some(row => row.status === "failed" && !studioQueueWaitKind(row))) {
        return show("failed", "有作业失败", "有作业失败", "请在“待处理”中查看失败详情和重试选项。");
    }
    const cancelled = phases.find(p => p.status === "cancelled");
    if (cancelled) return show("cancelled", "已取消", `${cancelled.name}已取消`, "可在底部队列查看记录。");
    if (request?.state === "rejected") return show("failed", "提交失败", `${request.action}失败`,
        [request.error, "请修正后重新提交。"].filter(Boolean).join(" · "));
    if (state === "completed" || input.completed) return show("done", "已完成", "制作已完成", "可在底部队列查看作业记录。");
    if (state === "draft") return show("draft", "未开始", "尚未开始制作", "点击“开始制作”，先建立作品圣经，再规划分集。");
    if (state === "running") {
        if (!counts) return show("accepted", "已启动", "制作已启动", "后台尚未返回作业明细，请刷新状态。");
        return show("accepted", "等待调度", "制作已启动，等待调度", "暂无运行或排队的作业。状态会自动更新，也可以手动刷新。");
    }
    return show("unavailable", "状态不可用", "暂时无法确认制作进度", "请刷新状态。");
}

export function deriveGenesisSteps(input: StudioGenesisInput): GenesisStep[] {
    const { progress, chapterTruth, episodeCount, firstSampleReady } = input;
    const read = chapterTruth && chapterTruth.count > 0;
    const words = chapterTruth?.wordCount;
    const label = read
        ? `读取小说 · ${formatGenesisCount(chapterTruth.count)} 章${words == null ? "" : ` ${formatGenesisCount(words)} 字`}`
        : "读取小说";
    return [
        { key: "read", label, state: read ? "done" : "idle" },
        { key: "bible", label: "建立作品圣经：角色、道具、场景与画面规则", state: progress.bible },
        { key: "adapt", label: "分集改编：每集开场钩子与结尾悬念", state: progress.plan === "idle" && episodeCount > 0 ? "done" : progress.plan },
        { key: "sample", label: "第 1 集样片：剧本、段提示词与段视频", state: firstSampleReady ? "done" : "idle" },
    ];
}

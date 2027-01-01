/**
 * 待处理 inbox 的失败分类（真链路，不造假）。
 *
 * 影策真值（panels.tsx:608/624-643）把失败拆成 cast_failed（参考图）与 segment_failed（段视频），
 * 底层靠 drama_casts.image_status / drama_segments.video_status 两个专用状态字段。本地无这两张表，
 * 但 generation_logs 有两个写入时即落库的真实字段足以区分：
 *  - platform：图片走 image-dispatcher 写 "canvas-image"；段视频走 H3/comfyui/local 写
 *    "selected-video-model" / "comfyui" / "local" / "canvas-video"。
 *  - segment_id：段视频日志带真实 Clip 段 id（如 shot-01 / clip-xxx）；图片日志没有。
 *
 * 实测（~/.infinite-canvas/runtime.sqlite）：canvas-image 失败日志 node_id 指向 config-* /
 * production-asset-* / image-* 参考图节点、错误是「GPT Image 请求失败 / 上传参考图片到 ComfyUI失败」；
 * 段视频失败日志 platform=comfyui|local|selected-video-model 且 segment_id=shot-01 等、错误带 [h3-run]。
 * 因此按 platform+segment_id 分类是对真实写入字段的派生，不是编造的空分类。
 *
 * 不做的事：不引入 castId（本地日志无此字段）；不把 i2v/t2v 等执行模式当失败分类（taskMode 只是出图模式）；
 * 不把无法归类的失败（文本/音频/未知平台）伪装成 cast/segment，仍归 episode_error。
 */

export type InboxSegmentStep = "prompt" | "video";
export type InboxSegmentFocus = { episodeId: string; segmentId: string; step: InboxSegmentStep };

export type StudioInboxItem = {
    id: string;
    kind: "episode_error" | "stage_gap" | "job_failed" | "cast_failed" | "segment_failed";
    severity: "error" | "warning";
    title: string;
    detail: string;
    episodeId?: string;
    episodeNo?: number;
    segmentId?: string;
    segmentStep?: InboxSegmentStep;
    currentSegmentId?: string;
    canvasId?: string;
    nodeId?: string;
    logId?: string;
    runtimeTaskId?: string;
    retryBlocked?: string;
    /** A folder receipt is not a database pipeline job or a historical log. */
    folderState?: string;
    observationOnly?: boolean;
    /** 流水线作业已达重试上限被熔断：只有用户显式确认的手动重试才会重排。 */
    retryExhausted?: boolean;
    /** 流水线作业 id，供卡片上的手动重试调用真接口。 */
    jobId?: string;
    /** Opaque version of the confirmed failure, including its executable parent for cast images. */
    retryVersion?: string;
    retryTargetId?: string;
    /** 无作业归属的生成日志失败（如历史预设下线）：不可经「重试失败任务」重排，仅作历史证据展示。 */
    logOnly?: boolean;
    /** 日志派生项不可重试的原因（供卡片明示，避免误以为会重试这条）。 */
    retryHint?: string;
};

export type InboxLog = {
    id: string;
    projectId?: string;
    runtimeTaskId?: string;
    nodeId?: string;
    segmentId?: string;
    platform: string;
    status: string;
    error?: string;
    startedAt?: string;
    finishedAt?: string;
    updatedAt?: string;
    createdAt?: string;
};

export type InboxEpisode = {
    id: string;
    no: number;
    title: string;
    canvasId?: string | null;
    error?: string | null;
    /** 仅兼容独立的分集汇总。不要再把同批日志的失败次数当作第二个错误来源。 */
    jobs?: { failed: number; succeeded: number; running: number };
};

/**
 * 每集「当前仍在制作链路」的真值引用集合，用来过滤已被新资产体系取代的孤儿失败日志。
 * nodes：当前 director.assets 的 nodeId/sourceNodeId + 段 referenceBindings 的 sourceNodeId。
 * segments：当前仍在用的段 id（clip-xxx）。两者都来自该集 production 快照，不是编造。
 */
export type InboxActiveRefs = { nodes: Set<string>; segments: Set<string>; clips?: ReadonlyMap<string, string>; clipBindingsPending?: boolean };
export type InboxActiveRefMap = Map<string, InboxActiveRefs>;

/** 图片生成（参考图）落库的 platform 值。 */
export const IMAGE_FAILURE_PLATFORMS = new Set(["canvas-image"]);
/** 段视频生成落库的 platform 值。必须同时带 segment_id 才算「剧情段」。 */
export const SEGMENT_VIDEO_PLATFORMS = new Set(["comfyui", "local", "selected-video-model", "canvas-video"]);

export type FailureKind = "cast_failed" | "segment_failed" | "episode_error";

/** 当前制作稿中仍存在的段的视频失败态（来自 segment.state 或画布 Clip status/errorDetails）。 */
export type InboxSegmentFailureState = { segmentId: string; step?: InboxSegmentStep; status?: string; error?: string };
export const inboxClipKey = (nodeId: string | undefined, segmentId: string | undefined) => JSON.stringify([nodeId || "", segmentId || ""]);

const segmentStepOf = (log: InboxLog): InboxSegmentStep => String(log.platform).toLowerCase() === "canvas-text" ? "prompt" : "video";
export const inboxSegmentFailureKey = (item: StudioInboxItem) => JSON.stringify([item.episodeId, item.currentSegmentId || item.segmentId, item.segmentStep]);

/** Canonical production responses omit Clip mappings; read them from the episode canvas. */
export function inboxClipBindings(value: unknown): Array<{ id: string; nodeId: string; segmentId: string }> {
    const result: Array<{ id: string; nodeId: string; segmentId: string }> = [];
    if (!Array.isArray(value)) return result;
    for (const node of value) {
        if (!node?.id || !String(node.type || "").includes("h3") || String(node.type).includes("image")) continue;
        for (const clip of Array.isArray(node.metadata?.segments) ? node.metadata.segments : []) {
            const id = clip?.productionClipProjection?.targetId;
            if (typeof id === "string" && id && typeof clip?.id === "string" && clip.id) {
                result.push({ id, nodeId: String(node.id), segmentId: clip.id });
            }
        }
    }
    return result;
}

export type StudioSegmentAddress = Pick<StudioInboxItem, "episodeId" | "canvasId" | "nodeId" | "segmentId" | "segmentStep">;

/** Match real production IDs first. A canvas alias must match both the current node and Clip. */
export function resolveInboxSegmentFocus(item: StudioSegmentAddress, current: {
    episodeId: string; canvasId?: string | null; archived?: boolean;
    segments: ReadonlyArray<{ id: string }>;
    clipGroups: ReadonlyArray<{ id: string; segmentId?: string | null; nodeId?: string | null }>;
}): InboxSegmentFocus | null {
    if (!item.segmentId || item.episodeId !== current.episodeId || current.archived
        || (item.canvasId && item.canvasId !== current.canvasId)) return null;
    const step = item.segmentStep || "video";
    const candidates = current.segments.filter(segment => {
        const bindings = current.clipGroups.filter(group => group.id === segment.id);
        if (segment.id === item.segmentId) {
            // Text logs can use a text task node; only video logs identify their H3 node.
            return step === "prompt" || !item.nodeId || bindings.some(group => group.nodeId === item.nodeId);
        }
        return Boolean(item.nodeId && bindings.some(group => group.nodeId === item.nodeId && group.segmentId === item.segmentId));
    });
    return candidates.length === 1 ? { episodeId: current.episodeId, segmentId: candidates[0].id, step } : null;
}

/** Older servers can safely count only individually identified retryable job rows. */
export function inboxBulkRetryableCount(items: StudioInboxItem[], serverCount?: number): number {
    if (typeof serverCount === "number" && Number.isSafeInteger(serverCount) && serverCount >= 0) return serverCount;
    return new Set(items.filter(item => item.jobId && !item.logOnly && !item.retryBlocked && !item.retryExhausted
        && !item.detail.includes("ORPHAN_SEGMENT_CANCELED")).map(item => item.retryTargetId || item.jobId)).size;
}

/** 按真实日志字段归类失败；不认识的保持 episode_error，不伪造。 */
export function classifyFailureKind(log: InboxLog): FailureKind {
    const platform = String(log.platform || "").toLowerCase();
    const segment = String(log.segmentId || "").trim();
    if (segment && SEGMENT_VIDEO_PLATFORMS.has(platform)) return "segment_failed";
    // 段提示词撰写（canvas-text + 段归属）失败也是段级失败：待处理页按段定位，
    // 不能因为它不是视频任务就降级成整集 episode_error，与段卡「提示词撰写失败」同源。
    if (segment && platform === "canvas-text") return "segment_failed";
    if (IMAGE_FAILURE_PLATFORMS.has(platform)) return "cast_failed";
    return "episode_error";
}

function logTime(log: InboxLog): number {
    const t = Date.parse(String(log.finishedAt || log.startedAt || log.updatedAt || log.createdAt || ""));
    return Number.isFinite(t) ? t : 0;
}

/**
 * 从 episodes + generation_logs 派生待处理失败项。
 * 每条失败按「分类 + nodeId + segmentId」定位目标，只取该目标时间上最新的一条；
 * 最新一条已成功/运行中即视为已恢复，不再当失败（与 use-studio-data 的 lastError 口径一致）。
 *
 * activeRefMap 可选：某集若提供了当前链路引用集合，则失败目标必须是仍被引用的节点/段才算真实失败；
 * 已被新资产体系取代的旧 image-canvas 节点失败日志（gpt-image-2.6 等历史残留）据此过滤，避免
 * 界面整片红色失败。Map 里没有该集时不过滤，避免 production 尚未加载时误杀真实失败。
 */
export function deriveInboxFailureItems(episodes: InboxEpisode[], logs: InboxLog[], activeRefMap?: InboxActiveRefMap): StudioInboxItem[] {
    const items: StudioInboxItem[] = [];
    const byCanvas = new Map<string, Map<string, InboxLog>>();
    for (const log of logs) {
        if (!log.projectId) continue;
        const targets = byCanvas.get(log.projectId) ?? new Map<string, InboxLog>();
        byCanvas.set(log.projectId, targets);
        const kind = classifyFailureKind(log);
        const target = JSON.stringify([kind, kind === "segment_failed" ? segmentStepOf(log) : "", log.nodeId || "", log.segmentId || ""]);
        const prev = targets.get(target);
        if (!prev || logTime(log) >= logTime(prev)) targets.set(target, log);
    }
    for (const ep of episodes) {
        const active = activeRefMap?.get(ep.id);
        const aggregate = String(ep.error || "").trim();
        const failedCount = ep.jobs?.failed ?? 0;
        const hasAggregateError = Boolean(aggregate) || failedCount > 0;
        const canvasId = String(ep.canvasId || "");
        const failed = Array.from(byCanvas.get(canvasId)?.values() ?? [])
            .filter(log => ["failed", "error"].includes(String(log.status).toLowerCase()))
            .sort((a, b) => logTime(b) - logTime(a));
        for (const log of failed) {
            const kind = classifyFailureKind(log);
            const matchedClip = active?.clips?.get(inboxClipKey(log.nodeId, log.segmentId));
            // 只保留当前仍在制作链路里的失败目标。已被新资产体系取代的旧节点/旧段，
            // 失败日志是历史残留，过滤掉，避免界面整片红色失败。Map 无该集时不过滤。
            if (active) {
                if (kind === "cast_failed" && !active.nodes.has(String(log.nodeId || ""))) continue;
                // 未选中的分集尚无画布映射。没有独立失败信号时，不能仅凭旧节点 ID 将孤儿段判成当前失败。
                if (kind === "segment_failed" && !active.segments.has(String(log.segmentId || ""))
                    && !matchedClip && !(hasAggregateError && active.clipBindingsPending && Boolean(log.nodeId))) continue;
                // 无段归属的 episode_error 日志派生项同样适用孤儿口径：nodeId 与 segmentId 都不在
                // 当前链路引用集合内（或两者皆空）即历史残留（如已下线预设的旧视频节点日志），
                // 不进待处理；任一命中当前引用仍保留。无逐目标日志时的兜底卡走下方逻辑，不受此过滤影响。
                if (kind === "episode_error") {
                    const nodeId = String(log.nodeId || "").trim();
                    const segmentId = String(log.segmentId || "").trim();
                    const inNodes = Boolean(nodeId) && active.nodes.has(nodeId);
                    const inSegments = Boolean(segmentId) && active.segments.has(segmentId);
                    if (!inNodes && !inSegments) continue;
                }
            }
            const reason = String(log.error || "").trim();
            const detail = reason && reason !== "[object Object]" ? reason.slice(0, 160) : "生成失败";
            // 日志派生项无 drama_pipeline_jobs 归属：「全部重试」重排的是作业行集合，永不包含它们。
            // 显式标 logOnly + 明示不可重试原因，避免卡片标题/按钮计数把它们算成可重试对象
            // （2026-12-12 实证：5 条无段归属预设下线日志被折成「改编拆镜失败」，按钮却重排作业集合）。
            const logOnlyMark = { logOnly: true, retryHint: "历史生成日志失败，无对应作业行，不可经「全部重试」重排；请在对应段卡单独重新生成" } as const;
            if (kind === "segment_failed") {
                const segmentId = String(log.segmentId || "");
                // 段视频失败与段提示词撰写失败同归段级：前者标题「剧情段」，后者须说清是撰写失败，
                // 否则待处理页看不出该重试撰写还是重跑视频。
                const segmentStep = segmentStepOf(log);
                const isPromptWrite = segmentStep === "prompt";
                items.push({
                    id: `segment:${ep.id}:${segmentStep}:${log.id}`,
                    kind: "segment_failed", severity: "error",
                    title: isPromptWrite ? `第 ${ep.no} 集 · 剧情段 ${segmentId} 提示词撰写失败` : `第 ${ep.no} 集 · 剧情段 ${segmentId} 视频生成失败`,
                    detail, episodeId: ep.id, episodeNo: ep.no,
                    segmentId, segmentStep, canvasId, currentSegmentId: matchedClip, nodeId: String(log.nodeId || ""), logId: log.id, runtimeTaskId: log.runtimeTaskId,
                    ...logOnlyMark,
                });
            } else if (kind === "cast_failed") {
                items.push({
                    id: `cast:${ep.id}:${String(log.nodeId || log.id)}`,
                    kind: "cast_failed", severity: "error",
                    title: `第 ${ep.no} 集 · 参考图生成失败`,
                    detail, episodeId: ep.id, episodeNo: ep.no, canvasId,
                    nodeId: String(log.nodeId || ""), logId: log.id, runtimeTaskId: log.runtimeTaskId,
                    ...logOnlyMark,
                });
            } else {
                items.push({
                    id: `episode:${ep.id}:${log.id}`,
                    kind: "episode_error", severity: "error",
                    title: `第 ${ep.no} 集：${ep.title}`,
                    detail, episodeId: ep.id, episodeNo: ep.no, canvasId, logId: log.id, runtimeTaskId: log.runtimeTaskId,
                    ...logOnlyMark,
                });
            }
        }
        // 只有独立的失败汇总才需要兜底。当前 Clip 绑定只负责定位，不能凭它创建失败卡。
        // 若逐目标失败均为孤儿，也不能还原成整集错误。
        if (!failed.length && hasAggregateError) {
            items.push({
                id: `episode:${ep.id}`, kind: "episode_error", severity: "error",
                title: `第 ${ep.no} 集：${ep.title}`,
                detail: aggregate || `${failedCount} 个生成任务失败`,
                episodeId: ep.id, episodeNo: ep.no,
            });
        }
    }
    return items;
}

/**
 * 从当前制作稿的段视频失败态派生待处理项。
 * generation_logs 可能尚未到达（后台未连接/日志延迟），但画布 Clip 与 segment.state
 * 已经带着真实失败原因；这时段卡显示「视频生成失败」，待处理页也必须能看到同一条。
 * 只接受当前制作稿里仍存在的段，且必须有非空失败原因，不编造 detail。
 */
export function deriveInboxSegmentFailureItems(
    episodes: InboxEpisode[],
    statesByEpisode: Map<string, InboxSegmentFailureState[]>,
): StudioInboxItem[] {
    const items: StudioInboxItem[] = [];
    for (const ep of episodes) {
        for (const state of statesByEpisode.get(ep.id) || []) {
            const status = String(state.status || "").toLowerCase();
            if (status !== "failed" && status !== "error") continue;
            const detail = String(state.error || "").trim().slice(0, 160);
            if (!detail) continue;
            const segmentId = String(state.segmentId || "").trim();
            if (!segmentId) continue;
            items.push({
                id: `segment-state:${ep.id}:${state.step || "video"}:${segmentId}`,
                kind: "segment_failed", severity: "error",
                title: `第 ${ep.no} 集 · 剧情段 ${segmentId}${state.step === "prompt" ? " 提示词撰写失败" : " 视频生成失败"}`,
                detail, episodeId: ep.id, episodeNo: ep.no, segmentId, segmentStep: state.step || "video",
                logOnly: true, retryHint: "画布段失败状态，无对应作业行，不可经「全部重试」重排；请在对应段卡单独重新生成",
            });
        }
    }
    return items;
}

/** 待处理页的一张卡：影策 groupInbox 的同构形状（真实 kind + 具体原因 + 命中的 items）。 */
export type InboxGroup = {
    key: string;
    kind: "episode_error" | "review" | "stage_gap" | "cast_failed" | "segment_failed";
    title: string;
    detail: string;
    reason?: string;
    items: StudioInboxItem[];
    episodeId?: string;
    segmentId?: string;
    severity: "error" | "warning" | "info";
};

/**
 * 分组用的原因类：剥掉 detail 里每次都不同的 ID/URL，只留真正的故障类型。
 * 否则 6 条「分集不存在」只因 episodeId 不同就被拆成 6 张卡，与影策同因折叠的口径不符。
 * 原始 detail 仍留在 group.reason 供查看，不丢证据。
 */
export function reasonClassOf(detail: string): string {
    const raw = String(detail || "");
    if (/分集不存在|EPISODE_NOT_FOUND/.test(raw)) return "EPISODE_GONE";
    // 尾帧链的连锁失败：前一段没成片 → 本段无法截尾帧。同一条链上的若干段是同一个根因，
    // 不能各自算一项独立失败，也不能把某个具体 clip id 当整组原因展示。
    if (/上一段尚未成功收片|无法截取最新尾帧/.test(raw)) return "TAIL_CHAIN_BROKEN";
    // ComfyUI 连接/任务状态查询失败：同一类环境故障，归一后避免同一原因拆成多张卡。
    if (/ComfyUI WebSocket 连接出错|查询 ComfyUI 任务状态失败|提交 ComfyUI 工作流失败/.test(raw)) return "COMFYUI_UNAVAILABLE";
    return raw
        .replace(/episode-[A-Za-z0-9_-]+/gi, "episode:<id>")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
        .replace(/[0-9a-f]{12,}/gi, "<id>")
        .replace(/https?:\/\/\S+/gi, "<url>")
        .replace(/\s+/g, " ")
        .trim();
}

/** 对齐影策 groupInbox：按「kind + 原因类」分组，同因折叠成一张卡并保留逐项 chip。 */
export function groupInboxFailures(items: StudioInboxItem[]): InboxGroup[] {
    const guidance = (item: StudioInboxItem) => {
        if (item.observationOnly) return inboxRecoveryAdvice(item)!;
        if (item.retryBlocked) return item.retryBlocked;
        const advice = inboxRecoveryAdvice(item);
        if (advice) return advice;
        if (item.logOnly && item.kind === "segment_failed") return item.segmentStep === "prompt"
            ? "没有可重试的旧作业。可打开本段，核对已有正文后再选择撰写；将按当前输入发起新任务。"
            : "没有可重试的旧作业。先查看本段队列与已有成片，确认旧任务已结束，再用当前输入生成。";
        if (item.logOnly) return item.retryHint || "历史日志失败，无对应作业行，不可经「全部重试」重排。";
        if (item.kind === "cast_failed") return "参考图生成失败：可到项目资产页修改外观后重做，或重试失败任务。";
        if (item.kind === "segment_failed") return "剧情段视频生成失败：可定位到对应段查看原因，或重试失败任务。";
        if (item.kind === "stage_gap") return "剧情制作尚未推进到下一阶段，按提示继续改编或生成。";
        if (!item.jobId) return "未找到对应的失败作业，可查看当前分集和失败原因。";
        return item.retryExhausted ? "作业已达重试上限被自动重试熔断。确认根因已处理可点「手动重试」；否则先重新改编本集或重跑流水线。" : "该集生成任务失败，查看原因后可重试。";
    };
    const groups = new Map<string, InboxGroup>();
    for (const item of items) {
        if (!["episode_error", "job_failed", "cast_failed", "segment_failed", "stage_gap"].includes(item.kind)) continue;
        const kind: InboxGroup["kind"] = item.kind === "job_failed" ? "episode_error" : item.kind as InboxGroup["kind"];
        const reasonClass = reasonClassOf(item.detail);
        // 日志派生项与真作业失败同 kind+同因不得同卡：前者不可重排、后者可重排，
        // 混卡会让「全部重试 N 项」冒充日志项已被重排（2026-12-12 第4集 5 条预设下线日志实证）。
        const key = `${kind}|${item.folderState ? "folder:"+item.folderState : item.logOnly ? "logOnly" : "job"}|${item.segmentStep || ""}|${item.observationOnly ? "observation" : "execution"}|${reasonClass}`;
        const existing = groups.get(key);
        if (existing) { existing.items.push(item); continue; }
        const reason = reasonClass === "EPISODE_GONE"
            ? "分集不存在：该作业引用的分集已被删除，原失败记录仍在后台历史中。"
            : reasonClass === "TAIL_CHAIN_BROKEN"
                ? "尾帧链断裂：上一段没有成功成片，本段无法截取其尾帧作为首帧。先重试链上最早的失败段，后续段会自动恢复。"
                : reasonClass === "COMFYUI_UNAVAILABLE"
                    ? "ComfyUI 连接或任务状态查询失败：请先核对原任务与引擎连接状态。"
                    : item.detail;
        groups.set(key, {
            key, kind, severity: kind === "stage_gap" || item.folderState && item.severity==="warning" ? "warning" : "error",
            title: item.title, detail: guidance(item),
            reason,
            items: [item], episodeId: item.episodeId, segmentId: item.segmentId,
        });
    }
    const order: InboxGroup["kind"][] = ["episode_error", "cast_failed", "segment_failed", "stage_gap"];
    for (const group of groups.values()) {
        if (group.items.length <= 1) continue;
        const label = group.kind === "cast_failed" ? "参考图生成失败"
            : group.kind === "segment_failed" ? "剧情段视频生成失败"
                : group.kind === "stage_gap" ? "阶段缺口" : "改编拆镜失败";
        // 日志派生组只报历史失败数，不冒充可重排的改编拆镜失败；真作业组标题才与按钮集合同口径。
        group.title = group.items[0]?.folderState ? `${group.items.length} 项${group.items[0].title.split(" · ").at(-1)}` : group.items[0]?.observationOnly
            ? `${group.items.length} 项原任务待核对`
            : group.items[0]?.logOnly
            ? group.kind === "segment_failed"
                ? `${group.items.length} 项历史${group.items[0].segmentStep === "prompt" ? "提示词撰写" : "视频生成"}失败`
                : `${group.items.length} 项历史生成日志失败（不可重试）`
            : group.reason?.includes("分集不存在")
                ? `${group.items.length} 个已删除分集的改编拆镜作业失败`
                : `${group.items.length} 项${label}`;
    }
    return [...groups.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** UI can only claim that a selected video differs from current inputs when
 * the producer's exact current target has affirmative outdated evidence. A
 * missing response or a duplicated ID is not evidence to fix another Clip. */
export function countInboxChangedInputs(
    targets: ReadonlySet<string>,
    rows: readonly { targetId?: string; storageKey: string; inputOutdated?: boolean; outputState?: string }[] | undefined,
): number | undefined {
    if (!rows) return undefined;
    const byTarget = new Map<string, boolean | null>();
    for (const row of rows) {
        if (row.targetId && targets.has(row.targetId)) {
            byTarget.set(row.targetId, byTarget.has(row.targetId) ? null
                : row.storageKey.startsWith("video:") && (row.inputOutdated === true || row.outputState === "outdated"));
        }
    }
    return [...byTarget.values()].filter(value => value === true).length;
}

export type InboxSection = "decision" | "generation" | "review";
export function inboxSectionOf(group: InboxGroup): InboxSection {
    if (group.key.startsWith("quality:")) return "review";
    return group.kind === "review" || group.kind === "stage_gap" ? "decision" : "generation";
}

/** Keep a suspected connection/observation problem distinct from an actual
 * failed submission; recovery labels must never suggest a duplicate request. */
export function inboxRecoveryAdvice(item: StudioInboxItem): string | undefined {
    if (item.observationOnly) return "原任务状态待核对，先查看现有结果；连接恢复不代表应重新生成。";
    if (/CHARACTER_SHARED_SOURCE_AMBIGUOUS|SHARED_SOURCE_CONFLICT|SHARED_SOURCE_AMBIGUOUS/.test(item.detail))
        return "共享资产来源存在歧义，请先核对正式来源。";
    if (/上一段尚未成功收片|无法截取最新尾帧/.test(item.detail))
        return "先处理本段依赖的上一段，保留已有成片。";
    return undefined;
}

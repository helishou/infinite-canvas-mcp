/**
 * 成片自动重合成（影策 finalStale 真链路）。
 *
 * 影策真值：段视频产物更新后，后端自动重新合成成片；finalResource 是成片真值。
 * 本模块复用既有后端合成能力 VideoConcatBackend（与 pipeline.runRender /
 * POST /agent/video-concat/tasks 同一个 ffmpeg 拼接引擎），不另造合成逻辑。
 *
 * 触发：canvas-h3-run 父任务 task.completed（段视频已全部回写）→ index.ts 订阅 →
 * recomposeIfStale(episodeId)。只有「成片已存在且确实过期」才动手。
 */
import { createHash } from "node:crypto";
import type { RuntimeTask, TaskStore } from "../engine-contract/contracts.js";

export type FinalResource = { storageKey?: string; at?: string; stale?: boolean; durationSec?: number };

/** 段视频产物事实（与 web deriveFinalStale 同口径）。 */
export type SegmentVideoArtifact = {
    storageKey?: string;
    inputOutdated?: boolean;
    /** 产出该视频的 generation_log.finishedAt（缺失则不参与时间对账，不猜时间）。 */
    generatedAt?: string;
};

const STALE_TOLERANCE_MS = 1000;

function productionFinal(draft: unknown): FinalResource | undefined {
    const workflow = (draft as Record<string, any> | undefined)?.director?.workflow;
    return workflow?.finalResource as FinalResource | undefined;
}

/**
 * 成片是否过期（与 web/src/pages/drama-studio/use-studio-data.ts deriveFinalStale 完全一致）：
 * - 没有成片产物就不谈过期；
 * - 任一段视频的产生时刻晚于 finalResource.at（+1s 容差）→ 旧版。
 * finalResource.stale 只在合成当时写 false，全仓没有翻 true 的链路，不作为真值。
 */
export function isFinalStale(final: FinalResource | undefined, segments: readonly SegmentVideoArtifact[]): boolean {
    if (!final?.storageKey) return false;
    // inputOutdated 是段级标记（段提示词/引用改过、段视频取自旧输入），不单独判成片过期：
    // 它在合成落库后不清、且先于段视频重新生成置真，只凭它判过期会把刚合成的成片误标过期
    // （第4集实证：20:50 合成的成片因 8 段 inputOutdated 被误标过期且无法手动重合成）。
    // 成片是否过期由时间对账定：当前段视频生成时间晚于成片合成时间即未进成片。
    if (!final.at) return false;
    const composed = Date.parse(final.at);
    if (!Number.isFinite(composed)) return false;
    return segments.some((segment) => {
        if (!segment.generatedAt) return false;
        const produced = Date.parse(segment.generatedAt);
        return Number.isFinite(produced) && produced > composed + STALE_TOLERANCE_MS;
    });
}

type RenderRecord = Record<string, any>;
type RenderManifest = { groups: readonly RenderRecord[]; sources: readonly RenderRecord[] };

/** 已发布的分组优先；没有正式分组字段时才退回旧画布历史。 */
export function productionRenderManifest(production: { draft?: unknown; published?: unknown }): RenderManifest | undefined {
    const published = production.published as RenderRecord | undefined;
    const draft = production.draft as RenderRecord | undefined;
    const revision = [published, draft].find((item) => Array.isArray(item?.clipGroups));
    if (!revision) return undefined;
    const sources = revision.director?.source?.segments;
    return { groups: revision.clipGroups, sources: Array.isArray(sources) ? sources : [] };
}

function canvasRenderSegments(canvas: RenderRecord | null | undefined, manifest?: RenderManifest): Array<RenderRecord | undefined> {
    const nodes: RenderRecord[] = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
    const segments = (node: RenderRecord | undefined): RenderRecord[] =>
        Array.isArray(node?.metadata?.segments) ? node.metadata.segments : [];
    if (!manifest) return nodes.flatMap(segments);
    const nodeSegments = new Map(nodes.map((node) => [String(node.id ?? ""), new Map(segments(node).map((segment) => [String(segment.id ?? ""), segment]))]));
    return manifest.groups.map((group) => {
        if (!group.nodeId || !group.segmentId) return undefined;
        const segment = nodeSegments.get(String(group.nodeId))?.get(String(group.segmentId));
        const target = segment?.productionClipProjection?.targetId;
        return target && group.id && target !== group.id ? undefined : segment;
    });
}

function currentVideo(segment: RenderRecord | undefined): string {
    if (!segment) return "";
    if (segment.resultStorageKey) return String(segment.resultStorageKey);
    if (segment.inputOutdated) return ""; // A repartition retired this selection; results are history only.
    const history: RenderRecord[] = Array.isArray(segment.results) ? segment.results : [];
    return String(history.findLast((result) => Boolean(result?.storageKey))?.storageKey ?? "");
}

/** 已有正式分组时，只按当前剧本顺序拼接；同一媒体可在不同 Clip 重复使用。 */
export function collectFinalClips(canvas: RenderRecord | null | undefined, manifest?: RenderManifest): Array<{ storageKey: string; duration: number }> {
    const seen = new Set<string>();
    return canvasRenderSegments(canvas, manifest).flatMap((segment) => {
        const storageKey = currentVideo(segment);
        if (!storageKey || (!manifest && seen.has(storageKey))) return [];
        seen.add(storageKey);
        return [{ storageKey, duration: Math.max(0, Number(segment?.duration) || 0) }];
    });
}

export function collectFinalVideos(canvas: RenderRecord | null | undefined): string[] {
    return collectFinalClips(canvas).map((clip) => clip.storageKey);
}

/** 过期但有产物的段只计数；没有视频的锁定段不阻止合成。 */
export function renderReadiness(
    canvas: RenderRecord | null | undefined,
    groups: readonly RenderRecord[],
    sources: readonly RenderRecord[],
): { total: number; missing: number; stale: number } {
    const locked = new Set(sources.filter((item) => item?.locked === true).map((item) => String(item.id ?? "")));
    const required = groups.filter((group) => !locked.has(String(group.id ?? "")));
    const segments = canvasRenderSegments(canvas, { groups: required, sources });
    let missing = 0;
    let stale = 0;
    for (const segment of segments) {
        if (!currentVideo(segment)) missing += 1;
        else if (segment?.inputOutdated === true) stale += 1;
    }
    return { total: segments.length, missing, stale };
}

export type DbLike = {
    getDramaEpisode(id: string): { id: string; canvasId?: string | null } | null;
    getCanvasProject(id: string): Record<string, any> | null;
    getGenerationLog(id: string): { finishedAt?: string; startedAt?: string } | null;
};

export type ProductionLike = {
    get(id: string): { revision: number; draft?: unknown; published?: unknown };
    edit(id: string, raw: unknown): unknown | Promise<unknown>;
};

export type VideoConcatLike = {
    run(videos: string[], output?: string, longEdge?: number | "auto", clientTaskId?: string, parentTaskId?: string, layout?: unknown, durations?: number[]): Promise<RuntimeTask>;
};

export type RecomposeDeps = {
    db: DbLike;
    production: ProductionLike;
    videoConcat: VideoConcatLike;
    tasks: Pick<TaskStore, "get">;
    events?: { publish(event: Record<string, unknown>): unknown };
    now?: () => string;
    pollMs?: number;
    timeoutMs?: number;
};

export type RecomposeResult =
    | { status: "composed"; episodeId: string; storageKey: string; at: string; videos: number }
    | { status: "skipped"; episodeId: string; reason: "no-episode" | "no-final" | "no-videos" | "not-stale" | "missing-clips" }
    | { status: "busy"; episodeId: string }
    | { status: "failed"; episodeId: string; error: string };

/**
 * 从画布真实产物派生「段时间」并判断成片是否过期。
 * 时间只取 generation_logs 的 finishedAt/startedAt，查不到就不参与（不猜）。
 */
export function segmentArtifacts(canvas: Record<string, any> | null | undefined, db: DbLike, manifest?: RenderManifest): SegmentVideoArtifact[] {
    const artifacts: SegmentVideoArtifact[] = [];
    for (const segment of canvasRenderSegments(canvas, manifest)) {
        if (!segment) continue;
        const key = currentVideo(segment);
        // 只认当前产物的日志时间：results[] 是按时间累加的历史，取首个命中会拿到旧版本的时间、
        // 漏掉「当前段视频在合成后重新生成」（第4集实证）。按 storageKey 对齐当前产物再查日志。
        let generatedAt = "";
        const results = Array.isArray(segment?.results) ? segment.results : [];
        const current = key ? results.find((result) => String((result as Record<string, any>)?.storageKey || "") === key) : undefined;
        const logId = String((current as Record<string, any>)?.generationLogId || "");
        if (logId) {
            const log = db.getGenerationLog(logId);
            generatedAt = String(log?.finishedAt || log?.startedAt || "");
        }
        artifacts.push({
            ...(key ? { storageKey: key } : {}),
            inputOutdated: segment?.inputOutdated === true,
            ...(generatedAt ? { generatedAt } : {}),
        });
    }
    return artifacts;
}

function concatStorageKey(result: Record<string, unknown> | null | undefined): string {
    const media = result?.media as Record<string, unknown> | undefined;
    return String(media?.storageKey || result?.storageKey || media?.url || "");
}

function videosFingerprint(videos: readonly string[]): string {
    return createHash("sha256").update(videos.join("\n")).digest("hex").slice(0, 16);
}

export class FinalComposer {
    private readonly composing = new Set<string>();
    private readonly now: () => string;
    private readonly pollMs: number;
    private readonly timeoutMs: number;

    constructor(private readonly deps: RecomposeDeps) {
        this.now = deps.now || (() => new Date().toISOString());
        this.pollMs = deps.pollMs ?? 300;
        this.timeoutMs = deps.timeoutMs ?? 5 * 60 * 1000;
    }

    /** 当前是否正在为某集合成（供触发层去重/观测）。 */
    isComposing(episodeId: string): boolean { return this.composing.has(episodeId); }

    private async waitTerminal(taskId: string): Promise<RuntimeTask> {
        const deadline = Date.now() + this.timeoutMs;
        for (;;) {
            const task = this.deps.tasks.get(taskId);
            if (!task) throw new Error(`RECOMPOSE_TASK_MISSING: ${taskId}`);
            if (task.status === "succeeded" || task.status === "failed" || task.status === "cancelled") return task;
            if (Date.now() >= deadline) throw new Error(`RECOMPOSE_TIMEOUT: ${taskId}`);
            await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        }
    }

    /**
     * 当成片已存在且相关段视频更新/inputOutdated 时自动重新合成。
     * 幂等：按 (episodeId, 视频集合) 复用视频拼接任务；合成中（composing）重复触发直接跳过；
     * 合成后 finalResource.at 刷新，后续重复触发因不再 stale 而跳过。
     */
    async recomposeIfStale(episodeId: string, opts?: { force?: boolean }): Promise<RecomposeResult> {
        if (this.composing.has(episodeId)) return { status: "busy", episodeId };
        const episode = this.deps.db.getDramaEpisode(episodeId);
        if (!episode?.canvasId) return { status: "skipped", episodeId, reason: "no-episode" };

        const production = this.deps.production.get(episodeId);
        const final = productionFinal(production?.draft);
        // 关键口径：只在「成片已存在」时自动重合成；从没合成过的集不擅自合成。
        if (!final?.storageKey) return { status: "skipped", episodeId, reason: "no-final" };

        const canvas = this.deps.db.getCanvasProject(episode.canvasId);
        const manifest = productionRenderManifest(production);
        if (manifest && renderReadiness(canvas, manifest.groups, manifest.sources).missing) {
            return { status: "skipped", episodeId, reason: "missing-clips" };
        }
        const clips = collectFinalClips(canvas, manifest);
        const videos = clips.map((clip) => clip.storageKey);
        if (!videos.length) return { status: "skipped", episodeId, reason: "no-videos" };

        if (!opts?.force && !isFinalStale(final, segmentArtifacts(canvas, this.deps.db, manifest))) {
            return { status: "skipped", episodeId, reason: "not-stale" };
        }

        this.composing.add(episodeId);
        try {
            const clientTaskId = `final-recompose-${episodeId}-${videosFingerprint(videos)}`;
            const started = await this.deps.videoConcat.run(videos, "", "auto", clientTaskId, undefined, "sequence", clips.map((clip) => clip.duration));
            const task = await this.waitTerminal(started.id);
            if (task.status !== "succeeded") throw new Error(task.error || `RECOMPOSE_${task.status.toUpperCase()}`);
            const storageKey = concatStorageKey(task.result);
            if (!storageKey) throw new Error("RECOMPOSE_NO_RESULT: 合成任务没有产出 storageKey");

            const at = this.now();
            const current = this.deps.production.get(episodeId);
            await this.deps.production.edit(episodeId, {
                operationId: `final-recompose-${episodeId}-${at}`,
                expectedRevision: Number(current?.revision || 0),
                ops: [{ type: "set_director_workflow", patch: { finalResource: { storageKey, at, stale: false } } }],
            });
            this.deps.events?.publish({
                type: "final-recomposed",
                entityId: episodeId,
                payload: { episodeId, storageKey, at, videos: videos.length },
            });
            return { status: "composed", episodeId, storageKey, at, videos: videos.length };
        } catch (error) {
            return { status: "failed", episodeId, error: error instanceof Error ? error.message : String(error) };
        } finally {
            this.composing.delete(episodeId);
        }
    }
}

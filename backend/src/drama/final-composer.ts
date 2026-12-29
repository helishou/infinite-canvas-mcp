import { isOwnedH3ExecutionNode, segmentExecutionIndex } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { statSync } from "node:fs";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
/**
 * 成片自动重合成（影策 finalStale 真链路）。
 *
 * 影策真值：段视频产物更新后，后端自动重新合成成片；finalResource 是成片真值。
 * 本模块复用既有后端合成能力 VideoConcatBackend（与 pipeline.runRender /
 * POST /agent/video-concat/tasks 同一个 ffmpeg 拼接引擎），不另造合成逻辑。
 *
 * 触发：canvas-h3-run 父任务 task.completed（段视频已全部回写）→ index.ts 订阅 →
 * recomposeIfStale(episodeId)。首次出齐及已选视频变化时合成；生成参数的新鲜度不决定拼接资格。
 */
import { commandFingerprint } from "../canvas/collaboration.js";
import type { H3RunPlanner } from "../canvas/h3-run-planner.js";
import type { BackendDatabase, CanvasProject } from "../db.js";
import { archivedDurationSeconds, clipAddress, finalClipManifest, currentFinalClipAddresses, episodeFinalMatches, finalTechnicalProof, sequenceConcatMatches, writeArchivedFinal, verifyFinalArchive, assertFinalArchiveIdentity, type RenderClipInput } from "./final-compose-guards.js";
import type { RuntimeTask, TaskStore } from "../engine-contract/contracts.js";

export type FinalResource = { storageKey?: string; key?: string; at?: string; stale?: boolean; durationSec?: number; clipManifest?: ReturnType<typeof finalClipManifest> };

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

/** The current Studio uses draft source order; a previous published cut
 * must not overwrite a newer working final. Keep pipeline publication separate. */
function automaticRenderManifest(production: Pick<RenderProduction, "draft" | "published">): RenderManifest | undefined {
    const draft = productionRenderManifest({ draft: production.draft });
    const manifest = draft ?? productionRenderManifest(production);
    if (!manifest?.sources.length) return manifest;
    const groups = new Map<string, RenderRecord | undefined>();
    for (const group of manifest.groups) groups.set(group.id, groups.has(group.id) ? undefined : group);
    return { ...manifest, groups: manifest.sources.map(({ id }) => groups.get(id) ?? { id }) };
}

type RenderPosition = { targetId: string; nodeId: string; segment: RenderRecord };

function canvasRenderPositions(canvas: RenderRecord | null | undefined, manifest?: RenderManifest): Array<RenderPosition | undefined> {
    const nodes: RenderRecord[] = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
    const segments = (node: RenderRecord): RenderRecord[] =>
        Array.isArray(node?.metadata?.segments) ? node.metadata.segments : [];
    if (!manifest) return nodes.flatMap(node => segments(node).map(segment => ({ targetId: String(segment.productionClipProjection?.targetId ?? ""), nodeId: String(node.id ?? ""), segment })));
    const nodeSegments = new Map(nodes.map(node => [String(node.id ?? ""), new Map(segments(node).map(segment => [String(segment.id ?? ""), segment]))]));
    return manifest.groups.map(group => {
        if (!group.nodeId || !group.segmentId) return undefined;
        const nodeId = String(group.nodeId);
        const segment = nodeSegments.get(nodeId)?.get(String(group.segmentId));
        const target = segment?.productionClipProjection?.targetId;
        return !segment || (target && group.id && target !== group.id) ? undefined : { targetId: String(group.id ?? ""), nodeId, segment };
    });
}

function canvasRenderSegments(canvas: RenderRecord | null | undefined, manifest?: RenderManifest) {
    return canvasRenderPositions(canvas, manifest).map(position => position?.segment);
}

function currentVideo(segment: RenderRecord | undefined): string {
    if (!segment) return "";
    if (segment.resultStorageKey) return String(segment.resultStorageKey);
    if (segment.inputOutdated) return ""; // A repartition retired this selection; results are history only.
    const history: RenderRecord[] = Array.isArray(segment.results) ? segment.results : [];
    return String(history.findLast((result) => Boolean(result?.storageKey))?.storageKey ?? "");
}

export type SelectedRenderClip = RenderClipInput & { targetId: string; nodeId: string; segmentId: string; generationLogId: string; sourceTaskId: string; selected: boolean; takeVersion?: number; takeSha256?: string; plannedDuration?: number };

/** duration 只用于成片时间轴。保留计划值供写回时检测并发改镜，不改动分镜或视频生成参数。 */
function useSelectedMediaDuration(clip: SelectedRenderClip, durationMs: number | null | undefined) {
    const actual = archivedDurationSeconds(durationMs);
    if (actual !== undefined && actual !== clip.duration) {
        clip.plannedDuration = clip.duration;
        clip.duration = actual;
    }
}

function selectedRenderClips(canvas: RenderRecord | null | undefined, manifest?: RenderManifest): SelectedRenderClip[] {
    const seen = new Set<string>();
    return canvasRenderPositions(canvas, manifest).flatMap(position => {
        if (!position) return [];
        const { targetId, nodeId, segment } = position;
        const storageKey = currentVideo(segment);
        if (!storageKey || (!manifest && seen.has(storageKey))) return [];
        seen.add(storageKey);
        const take = selectedH3Take(segment);
        return [{ targetId, nodeId, segmentId: String(segment.id ?? ""), storageKey, duration: Math.max(0, Number(segment.duration) || 0),
            generationLogId: String(take?.generationLogId || segment.generationLogId || ""), sourceTaskId: String(take?.taskId || ""),
            ...takeSelectionEvidence(take),
            selected: storageKey === segment.resultStorageKey && Boolean(take?.generationLogId) }];
    });
}

/** 已有正式分组时，只按当前剧本顺序拼接；同一媒体可在不同 Clip 重复使用。 */
export function collectFinalClips(canvas: RenderRecord | null | undefined, manifest?: RenderManifest): RenderClipInput[] {
    return selectedRenderClips(canvas, manifest).map(({ storageKey, duration }) => ({ storageKey, duration }));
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

/** Resolve the exact draft-order inputs eligible for actual final output. Old
 * historical media remains playable in legacy views, never input to a new final. */
export function resolveCurrentFinalSelection(episodeId: string, production: Pick<RenderProduction, "draft" | "published">,
    project: CanvasProject | null, planner: Pick<H3RunPlanner, "selectedOutputStates">, db: Pick<BackendDatabase, "getMediaFile">):
    { clips: SelectedRenderClip[]; reason?: "missing-clips" | "no-videos" | "clips-unverified" } {
    const manifest = automaticRenderManifest(production);
    if (manifest && renderReadiness(project, manifest.groups, manifest.sources).missing) return { clips: [], reason: "missing-clips" };
    const clips = selectedRenderClips(project, manifest);
    if (!project || !clips.length) return { clips: [], reason: "no-videos" };
    const states = currentFinalClipAddresses(planner.selectedOutputStates(project));
    const owner = { kind: "episode" as const, id: episodeId };
    const ownedAddresses = new Map<string, number>();
    for (const node of (project.nodes ?? []) as RenderRecord[]) {
        if (!isOwnedH3ExecutionNode(node, owner)) continue;
        for (const segment of Array.isArray(node.metadata?.segments) ? node.metadata.segments : []) {
            const address = clipAddress(String(node.id ?? ""), String(segment.id ?? ""));
            ownedAddresses.set(address, (ownedAddresses.get(address) || 0) + 1);
        }
    }
    const addresses = clips.map(clip => clipAddress(clip.nodeId, clip.segmentId));
    if (new Set(addresses).size !== addresses.length
        || clips.some((clip, i) => !clip.selected || ownedAddresses.get(addresses[i]) !== 1 || !states.has(addresses[i]))) {
        return { clips: [], reason: "clips-unverified" };
    }
    for (const clip of clips) useSelectedMediaDuration(clip, db.getMediaFile(clip.storageKey)?.durationMs);
    return { clips };
}

/** Ordinary composition uses the explicitly selected archive, not the generation
 * fingerprint. All formal Clips must be present in order; never use results[]
 * history as a substitute for a missing selection. */
export function resolveSelectedFinalSelection(episodeId: string, production: Pick<RenderProduction, "draft" | "published">,
    project: CanvasProject | null, db: Pick<DbLike, "getGenerationLog"> & Pick<BackendDatabase, "getMediaFile" | "db">):
    { clips: SelectedRenderClip[]; reason?: "missing-clips" | "no-videos" | "clips-unverified" } {
    const manifest = automaticRenderManifest(production);
    if (!project) return { clips: [], reason: "no-videos" };
    const positions = canvasRenderPositions(project, manifest).filter((row): row is RenderPosition => !!row);
    if (manifest && positions.length !== manifest.groups.length) return { clips: [], reason: "missing-clips" };
    if (!positions.length) return { clips: [], reason: "no-videos" };
    if (positions.some(({segment}) => !segment.resultStorageKey)) return { clips: [], reason: "missing-clips" };
    const clips = selectedRenderClips(project, manifest);
    const owner = { kind: "episode" as const, id: episodeId };
    const owned = new Map<string, number>();
    for (const node of (project.nodes ?? []) as RenderRecord[]) {
        if (!isOwnedH3ExecutionNode(node, owner)) continue;
        for (const segment of Array.isArray(node.metadata?.segments) ? node.metadata.segments : []) {
            const address = clipAddress(String(node.id ?? ""), String(segment.id ?? ""));
            owned.set(address, (owned.get(address) || 0) + 1);
        }
    }
    const targets = manifest?.groups.map(group => String(group.id || ""));
    const targetIndex = segmentExecutionIndex(project.nodes, owner);
    const addresses = clips.map(clip => clipAddress(clip.nodeId, clip.segmentId));
    if (clips.length !== positions.length || (targets && new Set(targets).size !== targets.length)
        || new Set(addresses).size !== addresses.length || clips.some((clip, i) => {
            const {segment} = positions[i];
            // A legacy selected archive without a retained log is allowed; an
            // ambiguous selection or explicitly foreign receipt is not.
            const matches = (Array.isArray(segment.results) ? segment.results : []).filter((row: RenderRecord) =>
                row.storageKey === clip.storageKey && (!segment.generationLogId || row.generationLogId === segment.generationLogId));
            const projected = segment.productionClipProjection?.targetId;
            const indexed = projected && targetIndex.byTarget.get(clip.targetId);
            if ((projected && (!indexed || indexed.nodeId !== clip.nodeId || indexed.segmentId !== clip.segmentId))
                || owned.get(addresses[i]) !== 1 || (!selectedH3Take(segment) && matches.length > 1)
                || (segment.generationLogId && !selectedH3Take(segment) && matches.length === 0 && Array.isArray(segment.results) && segment.results.length)
                || segment.firstPassReady === true || ["loading", "queued", "running", "awaiting_confirmation"].includes(String(segment.status))) return true;
            const log = clip.generationLogId ? db.getGenerationLog(clip.generationLogId) : null;
            if (log && ((log.projectId && log.projectId !== project.id) || (log.nodeId && log.nodeId !== clip.nodeId)
                || (log.segmentId && log.segmentId !== clip.segmentId) || (log.status && log.status !== "success")
                || (log.outputs?.length && !log.outputs.some(row => row.storageKey === clip.storageKey)))) return true;
            const media = db.getMediaFile(clip.storageKey);
            useSelectedMediaDuration(clip, media?.durationMs);
            try {
                const file = media && statSync(media.filePath, { throwIfNoEntry: false });
                return !media?.mimeType.startsWith("video/") || !file?.isFile() || file.size <= 0 || file.size !== media.bytes
                    || (clip.takeSha256 !== undefined && (selectedVideoArchiveDigest(media) !== clip.takeSha256
                        || !db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND version=? AND storage_key=? AND (sha256='' OR sha256=?)")
                            .get(episodeId,clip.targetId,clip.takeVersion ?? 0,clip.storageKey,clip.takeSha256)));
            } catch { return true; }
        })) return { clips: [], reason: "clips-unverified" };
    return { clips };
}

export type DbLike = {
    getDramaEpisode(id: string): { id: string; canvasId?: string | null; finalResource: string } | null;
    getCanvasProject(id: string): CanvasProject | null;
    getGenerationLog(id: string): { finishedAt?: string; startedAt?: string; projectId?: string; nodeId?: string; segmentId?: string; status?: string; outputs?: Array<Record<string, unknown>> } | null;
};

type RenderProduction = { revision: number; draft?: unknown; published?: unknown; archivedAt?: string | null };
export type ProductionLike = {
    get(id: string): RenderProduction;
    edit(id: string, raw: unknown, canvasPreparation?: undefined, sceneRuntime?: false,
        beforeCommit?: (next: RenderProduction, previous: RenderProduction) => void): unknown | Promise<unknown>;
};

/** Compare assembly identity, including draft changes made after publication,
 * without treating unrelated notes or workflow metadata as render edits. */
function assemblyIdentity(production: RenderProduction) {
    return [production.draft, production.published].map(snapshot => {
        const revision = snapshot as RenderRecord | undefined;
        const groups = revision?.clipGroups;
        const segments = revision?.director?.source?.segments;
        return [Array.isArray(groups) ? groups.map(({ id, nodeId, segmentId, shotIds }) => [id, nodeId, segmentId, shotIds]) : null,
            Array.isArray(segments) ? segments.map(({ id, locked }) => [id, locked === true]) : null];
    });
}

export type VideoConcatLike = {
    run(videos: string[], output?: string, longEdge?: number | "auto", clientTaskId?: string, parentTaskId?: string, layout?: unknown, durations?: number[]): Promise<RuntimeTask>;
};

export type RecomposeDeps = {
    db: DbLike & Pick<BackendDatabase, "db" | "getMediaFile" | "setEpisodeFinalResource">;
    planner: Pick<H3RunPlanner, "selectedOutputStates">;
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
    | { status: "skipped"; episodeId: string; reason: "no-episode" | "no-final" | "archived" | "no-videos" | "not-stale" | "missing-clips" | "clips-unverified" | "inputs-changed" }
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
        const logId = String(selectedH3Take(segment)?.generationLogId || "");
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

class FinalInputsChanged extends Error {}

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

    /** Assemble the current selected takes without superseding an intervening selection or final. */
    async recomposeIfStale(episodeId: string, opts?: { force?: boolean }): Promise<RecomposeResult> {
        if (this.composing.has(episodeId)) return { status: "busy", episodeId };
        const { db, production: service } = this.deps;
        const episode = db.getDramaEpisode(episodeId);
        const canvasId = episode?.canvasId;
        if (!episode || !canvasId) return { status: "skipped", episodeId, reason: "no-episode" };

        const production = service.get(episodeId);
        if (production.archivedAt) return { status: "skipped", episodeId, reason: "archived" };
        const final = productionFinal(production.draft);
        const hasFinal = Boolean(final?.storageKey || final?.key || episode.finalResource);
        const canvas = db.getCanvasProject(canvasId);
        const manifest = automaticRenderManifest(production);
        // A first final requires a formal sequence, not an arbitrary free canvas.
        if (!hasFinal && !manifest) return { status: "skipped", episodeId, reason: "no-final" };
        const { clips, reason } = resolveSelectedFinalSelection(episodeId, production, canvas, db);
        if (reason) return { status: "skipped", episodeId, reason };
        const manifestChanged = final?.clipManifest?.version === 1 && Array.isArray(final.clipManifest.clips)
            && commandFingerprint(finalClipManifest(final.clipManifest.clips)) !== commandFingerprint(finalClipManifest(clips));
        const hasManifest = final?.clipManifest?.version === 1 && Array.isArray(final.clipManifest.clips);
        const needsCompose = !hasFinal || (hasManifest ? manifestChanged : final?.stale === true
            || isFinalStale({ ...final, storageKey: final?.storageKey || final?.key || episode.finalResource }, segmentArtifacts(canvas, db, manifest)));
        if (!opts?.force && !needsCompose) {
            return { status: "skipped", episodeId, reason: "not-stale" };
        }

        const assembly = commandFingerprint(assemblyIdentity(production));
        const intent = commandFingerprint(clips);
        const videos = clips.map(clip => clip.storageKey);
        this.composing.add(episodeId);
        try {
            const clientTaskId = `final-recompose-${episodeId}-${intent.slice(0, 24)}`;
            const started = await this.deps.videoConcat.run(videos, "", "auto", clientTaskId, undefined, "sequence", clips.map(clip => clip.duration));
            const task = await this.waitTerminal(started.id);
            if (task.status !== "succeeded") throw new Error(task.error || `RECOMPOSE_${task.status.toUpperCase()}`);
            const storageKey = (task.result?.media as { storageKey?: string } | undefined)?.storageKey;
            if (!storageKey) throw new Error("RECOMPOSE_NO_RESULT: 合成任务没有产出 storageKey");

            // Ordinary sequence tasks now return an actual audio/video proof too.
            // Existing receipts without proof remain usable as legacy, not verified.
            const proof = finalTechnicalProof(task, db.getMediaFile(storageKey));
            const archiveIdentity = await verifyFinalArchive(db, storageKey);
            const at = this.now();
            const operationId = `final-recompose-${episodeId}-${commandFingerprint([task.id, production.revision, final?.at, final?.storageKey, at]).slice(0, 24)}`;
            const liveRevision = service.get(episodeId).revision;
            await service.edit(episodeId, {
                operationId, expectedRevision: liveRevision,
                ops: [{ type: "set_director_workflow", patch: { finalResource: { storageKey, taskId: task.id, at, stale: false, clipManifest: finalClipManifest(clips), ...(proof ? {durationSec:proof.durationMs/1000,technicalVerification:proof} : {}) } } }],
            }, undefined, false, (_next, previous) => {
                const liveFinal = productionFinal(previous.draft);
                const current = resolveSelectedFinalSelection(episodeId, previous, db.getCanvasProject(canvasId), db);
                if (previous.archivedAt || liveFinal?.storageKey !== final?.storageKey || liveFinal?.key !== final?.key || liveFinal?.at !== final?.at || liveFinal?.stale !== final?.stale
                    || !episodeFinalMatches(db, episodeId, canvasId, episode.finalResource, liveFinal?.storageKey || liveFinal?.key || "")
                    || commandFingerprint(assemblyIdentity(previous)) !== assembly || current.reason
                    || commandFingerprint(current.clips) !== intent) throw new FinalInputsChanged();
                if (!sequenceConcatMatches(this.deps.tasks.get(task.id), storageKey, clips)) {
                    throw new Error("合成任务回执与本次视频顺序或时长不一致，已保留当前版本");
                }
                if (commandFingerprint(finalTechnicalProof(this.deps.tasks.get(task.id), db.getMediaFile(storageKey)) ?? null) !== commandFingerprint(proof ?? null))
                    throw new FinalInputsChanged();
                assertFinalArchiveIdentity(db, storageKey, archiveIdentity);
                writeArchivedFinal(db, episodeId, storageKey, task.id);
            });
            this.deps.events?.publish({
                type: "final-recomposed",
                entityId: episodeId,
                payload: { episodeId, storageKey, at, videos: videos.length },
            });
            return { status: "composed", episodeId, storageKey, at, videos: videos.length };
        } catch (error) {
            if (error instanceof FinalInputsChanged) return { status: "skipped", episodeId, reason: "inputs-changed" };
            return { status: "failed", episodeId, error: error instanceof Error ? error.message : String(error) };
        } finally {
            this.composing.delete(episodeId);
        }
    }
}

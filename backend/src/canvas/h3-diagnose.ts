import { exactH3TailFrameKey } from "@basketikun/canvas-agent/runtime-fields";
import { h3BoundaryKey, indexH3Boundaries, type H3BoundaryIndex } from "./h3-boundary-source.js";
import { createHash } from "node:crypto";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { effectiveCanvasNodeType } from "./image-references.js";
import { h3PromptContent } from "./h3-params.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { recordOf } from "./h3-run-input.js";
import type { Stores } from "../stores/types.js";

export type H3ClipBaseline = "published" | "draft";

export type H3ClipDiagnosisRow = {
    nodeId: string; segmentId: string; targetId: string | null; title: string | null; sourceShotId: string | null;
    baseline: H3ClipBaseline | null;
    livePromptHash: string | null; publishedPromptHash: string | null;
    promptState: "match" | "different" | "unavailable";
    liveSourceHash: string | null; publishedSourceHash: string | null;
    sourceState: "match" | "different" | "unavailable";
    code: string; reason: string; next: string; severity: "info"; status: string;
    video?: ReturnType<typeof selectedVideoEvidence>;
    tailContinuity?: ReturnType<typeof tailContinuityEvidence>;
};

export type H3ClipDiagnosis = {
    projectId: string; revision: number; ownerId: string | null;
    publishedVersion: number | null; productionRevision: number | null;
    baseline: H3ClipBaseline | null;
    total: number; returnedCount: number; offset: number; pageSize: number; truncated: boolean; nextOffset?: number;
    counts: { match: number; different: number; unavailable: number; missingLive: number };
    rows: H3ClipDiagnosisRow[];
};

const normalizedPromptHash = (prompt: unknown) =>
    typeof prompt === "string" && prompt.trim() ? createHash("sha256").update(h3PromptContent(prompt)).digest("hex") : null;

function compareRow(nodeId: string, segment: Record<string, unknown>, required: { promptContentHash?: string; sourceHash?: string; targetId?: string } | null, baseline: H3ClipBaseline | null): H3ClipDiagnosisRow {
    const targetId = required?.targetId || String(recordOf(segment.productionClipProjection).targetId || (required ? segment.id : "") || "") || null;
    const livePromptHash = normalizedPromptHash(segment.prompt);
    const publishedPromptHash = required?.promptContentHash || null;
    const promptState: H3ClipDiagnosisRow["promptState"] = !livePromptHash || !publishedPromptHash ? "unavailable"
        : livePromptHash === publishedPromptHash ? "match" : "different";
    const liveSourceHash = typeof segment.directorSourceHash === "string" ? segment.directorSourceHash : null;
    const publishedSourceHash = required?.sourceHash || null;
    const sourceState: H3ClipDiagnosisRow["sourceState"] = !liveSourceHash || !publishedSourceHash ? "unavailable"
        : liveSourceHash === publishedSourceHash ? "match" : "different";
    const authored = baseline === "draft";
    const code = promptState === "different" ? authored ? "CLIP_TEXT_DIFFERS_FROM_AUTHORED" : "CLIP_TEXT_DIFFERS_FROM_PUBLISHED"
        : promptState === "unavailable" ? "CLIP_TEXT_NOT_COMPARABLE"
        : sourceState === "different" ? "CLIP_SOURCE_HASH_DIFFERS" : authored ? "CLIP_MATCHES_AUTHORED" : "CLIP_MATCHES_PUBLISHED";
    const reason = !targetId && !required ? "活动 H3 画布 Clip 未绑定制作稿目标；仅报告现场证据，不推定其制作稿归属。"
        : promptState === "different"
        ? authored ? "现场正文与当前制作稿的历史正文基线不同（画布契约允许手动编辑，仅供参考）。" : "现场正文与最新发布的历史正文基线不同（画布契约允许手动编辑，仅供参考）。"
        : promptState === "unavailable" ? (livePromptHash ? authored ? "当前制作稿缺该段历史正文基线或哈希，无法比对。" : "发布稿缺该段历史正文基线或哈希，无法比对。" : "现场该段没有正文，无法比对。")
        : sourceState === "different" ? authored ? "现场记录的导演源哈希落后于当前制作稿。" : "现场记录的导演源哈希落后于当前发布源。" : authored ? "现场正文与导演源哈希均与当前制作稿一致。" : "现场正文与导演源哈希均与发布稿一致。";
    const next = promptState === "different"
        ? "译文和人工编辑都可能改变正文。请读取当前 H3 正文和目标就绪状态。":
        promptState === "unavailable" ? "历史产物不可用时，检查当前 H3 正文和参考绑定；缺少正文时回到新版制作台的提示词撰写步骤。"
        : "";
    return {
        nodeId, segmentId: String(segment.id || ""), targetId,
        title: typeof segment.title === "string" ? segment.title : null,
        sourceShotId: typeof segment.sourceShotId === "string" ? segment.sourceShotId : null,
        baseline,
        livePromptHash, publishedPromptHash, promptState,
        liveSourceHash, publishedSourceHash, sourceState,
        code, reason, next, severity: "info", status: String(segment.status || "idle"),
    };
}

type SelectedOutput = ReturnType<H3RunPlanner["selectedOutputStates"]>[number]["state"];

function selectedVideoEvidence(stores: Stores, projectId: string, row: H3ClipDiagnosisRow, segment: Record<string, unknown>, selectedState?: SelectedOutput) {
    const key = typeof segment.resultStorageKey === "string" ? segment.resultStorageKey : "";
    const candidates = Array.isArray(segment.results) ? segment.results : [];
    const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
    const value = (input: unknown) => typeof input === "string" && input.trim() ? input : null;
    const meta = key ? stores.media.meta(key) : null;
    const archive = meta?.mimeType.startsWith("video/") ? meta : null;
    const hasArchive = Boolean(archive || candidates.some(item => {
        const candidateKey = value(recordOf(item).storageKey);
        return candidateKey && stores.media.meta(candidateKey)?.mimeType.startsWith("video/");
    }));
    const logId = value(segment.generationLogId);
    const candidate = archive && logId ? stores.logs.get(logId) : null;
    const log = candidate && candidate.status === "success" && candidate.projectId === projectId
        && candidate.nodeId === row.nodeId && candidate.segmentId === row.segmentId
        && candidate.outputs.some(output => output.storageKey === key) ? candidate : null;
    const params = recordOf(log?.params.generationSettings);
    const videoStatus = row.status === "loading" ? "generating" : selectedState
        ?? (hasArchive ? "history_only" : key ? "archive_missing" : "none");
    return {
        state: videoStatus, hasArchive,
        actual: archive ? { storageKey: key, width: archive.width, height: archive.height, durationMs: archive.durationMs } : null,
        submitted: log ? {
            generationLogId: log.id, model: log.model ?? null, mode: log.taskMode ?? null,
            width: positive(params.width), height: positive(params.height), seconds: positive(params.duration),
            ...(typeof log.prompt === "string" && log.prompt ? { promptHash: normalizedPromptHash(log.prompt) } : {}),
            references: log.references.map(ref => ({
                token: value(ref.token), role: value(ref.role), usage: value(ref.usage), storageKey: value(ref.storageKey),
                sourceNodeId: value(ref.sourceNodeId), sourceSegmentId: value(ref.sourceSegmentId), sourceResultStorageKey: value(ref.sourceResultStorageKey),
            })),
        } : null,
    };
}

function tailContinuityEvidence(stores: Stores, edge: H3BoundaryIndex[string], project: NonNullable<ReturnType<Stores["projects"]["get"]>>,
    video: ReturnType<typeof selectedVideoEvidence>) {
    const nodeId = edge.source?.nodeId;
    const sourceNode = nodeId && Array.isArray(project.nodes) ? project.nodes.map(recordOf).find(node => node.id === nodeId) : undefined;
    const segments = recordOf(sourceNode?.metadata).segments;
    const previous = Array.isArray(segments) ? segments.map(recordOf).find(item => item.id === edge.source?.segmentId) : undefined;
    const currentVideo = typeof previous?.resultStorageKey === "string" ? previous.resultStorageKey : null;
    const expectedFrame = exactH3TailFrameKey(previous) || null;
    const ref = video.submitted?.references.find(item => item.usage === "continuity_reference");
    const actualFrame = ref?.storageKey || null;
    const actualSourceVideo = ref?.sourceResultStorageKey || null;
    // Different storage keys can identify identical bytes after extraction or reimport.
    const expectedDigest = expectedFrame ? stores.media.meta(expectedFrame)?.sha256 : undefined;
    const actualDigest = actualFrame ? stores.media.meta(actualFrame)?.sha256 : undefined;
    const sameFrame = !!expectedFrame && (actualFrame === expectedFrame || Boolean(expectedDigest && actualDigest && expectedDigest === actualDigest));
    const state = !video.submitted ? "unverified" : !actualFrame ? "not_submitted" as const :
        !edge.source || !currentVideo || !actualSourceVideo || (!ref?.sourceSegmentId || !ref.sourceNodeId) ? "unverified" as const :
        actualSourceVideo !== currentVideo || ref.sourceSegmentId !== edge.source.segmentId || ref.sourceNodeId !== edge.source.nodeId ? "different_source" as const :
        sameFrame ? "matching_archive" as const :
        expectedDigest && actualDigest ? "different_frame" as const : "unverified" as const;
    return { state, constraint: "soft_reference" as const, source: edge.source ?? null, expected: { video: currentVideo, frame: expectedFrame },
        submitted: { nodeId: ref?.sourceNodeId ?? null, segmentId: ref?.sourceSegmentId ?? null, video: actualSourceVideo, frame: actualFrame }, outputVideo: video.actual?.storageKey ?? null };
}

/** Legacy text comparison is informational. Current video validity uses the same proof as canvas_next. */
export function diagnoseH3Clips(stores: Stores, input: { projectId: string; nodeId?: string; nodeIds?: string[]; offset?: number; pageSize?: number }): H3ClipDiagnosis {
    const project = stores.projects.get(input.projectId);
    if (!project) throw new Error(`画布不存在: ${input.projectId}`);
    const published = stores.projects.getH3ProductionRequirements?.(input.projectId, project) || null;
    // A published version is the historical baseline when it has compiled text. Before
    // the first release it does not exist, so the current draft artifact is the only
    // meaningful baseline; reporting "not comparable" there hid real drift.
    const hasText = (value: typeof published) => Boolean(value?.clips.some(clip => clip.promptContentHash));
    const publishedReady = hasText(published);
    const draft = publishedReady ? null : stores.projects.getH3DraftRequirements?.(input.projectId, project) || null;
    const baseline: H3ClipBaseline | null = publishedReady ? "published" : hasText(draft) ? "draft" : null;
    const requirements = baseline === "draft" ? draft : published;
    const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : input.nodeId ? new Set([input.nodeId]) : null;
    const rows: H3ClipDiagnosisRow[] = [];
    const seen = new Set<string>();
    const segmentsByKey = new Map<string, Record<string, unknown>>();
    for (const node of project.nodes as Array<Record<string, unknown>>) {
        const nodeId = String(node.id || "");
        if (wanted && !wanted.has(nodeId)) continue;
        const metadata = node.metadata && typeof node.metadata === "object" && !Array.isArray(node.metadata) ? node.metadata as Record<string, unknown> : {};
        const segments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
        for (const segment of segments) {
            const segmentId = String(segment.id || "");
            if (!segmentId) continue;
            if (metadata.productionArchiveLabel) continue;
            const required = requirements?.clips.find(item => item.nodeId === nodeId && item.segmentId === segmentId);
            if (!required && !segment.directorEngine && !recordOf(segment.productionClipProjection).targetId && !isH3NodeType(effectiveCanvasNodeType(node))) continue;
            const key = `${nodeId}\u0000${segmentId}`;
            seen.add(key);
            segmentsByKey.set(key, segment);
            rows.push(compareRow(nodeId, segment, required || null, baseline));
        }
    }
    for (const clip of requirements?.clips || []) {
        if (wanted && !wanted.has(clip.nodeId)) continue;
        if (seen.has(`${clip.nodeId}\u0000${clip.segmentId}`)) continue;
        rows.push({
            nodeId: clip.nodeId, segmentId: clip.segmentId, targetId: clip.targetId || null, title: null, sourceShotId: null, baseline,
            livePromptHash: null, publishedPromptHash: clip.promptContentHash || null, promptState: "unavailable",
            liveSourceHash: null, publishedSourceHash: clip.sourceHash || null, sourceState: "unavailable",
            code: "CLIP_MISSING_ON_CANVAS", reason: "当前基线仍引用该目标，但现场画布节点或片段已不存在。",
            next: "核对画布节点是否被删除，或在导演工作台重新准备该目标。", severity: "info", status: "missing",
        });
    }
    const offset = Math.max(0, input.offset || 0);
    const pageSize = Math.min(Math.max(1, input.pageSize || 200), 1000);
    const page = rows.slice(offset, offset + pageSize);
    const truncated = offset + page.length < rows.length;
    if (page.length) {
        const hasSelectedVideo = page.some(row => segmentsByKey.get(`${row.nodeId}\u0000${row.segmentId}`)?.resultStorageKey);
        const current = publishedReady && hasSelectedVideo ? stores.projects.getH3DraftRequirements?.(input.projectId, project) : draft;
        const edges = current?.boundaries?.length ? indexH3Boundaries(project, current.boundaries,
            { id: current.ownerId, kind: current.ownerId === input.projectId ? "canvas" : "episode" }) : {};
        const selectedStates = new Map(hasSelectedVideo
            ? new H3RunPlanner(stores).selectedOutputStates(project, wanted?.size === 1 ? [...wanted][0] : undefined)
                .map(state => [`${state.nodeId}\u0000${state.segmentId}`, state.state] as const)
            : []);
        for (const row of page) {
            const key = `${row.nodeId}\u0000${row.segmentId}` as const;
            const segment = segmentsByKey.get(key);
            if (!segment) continue;
            row.video = selectedVideoEvidence(stores, input.projectId, row, segment, selectedStates.get(key));
            const edge = edges[h3BoundaryKey(row.nodeId, row.segmentId)];
            if (edge?.tailFrame) row.tailContinuity = tailContinuityEvidence(stores, edge, project, row.video);
        }
    }
    const counted = (state: H3ClipDiagnosisRow["promptState"]) => rows.filter(row => row.code !== "CLIP_MISSING_ON_CANVAS" && row.promptState === state).length;
    return {
        projectId: input.projectId, revision: Number(project.revision || 0), ownerId: (requirements || published)?.ownerId || null,
        publishedVersion: published?.version ?? null, productionRevision: (requirements || published)?.revision ?? null,
        baseline,
        total: rows.length, returnedCount: page.length, offset, pageSize, truncated, ...(truncated ? { nextOffset: offset + page.length } : {}),
        counts: {
            match: counted("match"), different: counted("different"), unavailable: counted("unavailable"),
            missingLive: rows.filter(row => row.code === "CLIP_MISSING_ON_CANVAS").length,
        },
        rows: page,
    };
}

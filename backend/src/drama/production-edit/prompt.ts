import { rows as clipRows } from "../clip-storyboard.js";
import { completeAuthorizedPromptWrite } from "../../segment-prompt-events.js";
import { reverseSyncPromptEdit, type PromptSourceMap } from "../prompt-reverse-sync.js";
import { adoptedDirectorFields } from "../input-merge.js";
import crypto from "node:crypto";
import { currentCompilationArtifact, preserveCompilationProvenance } from "@basketikun/canvas-agent/drama/compilation-scope";

import { isSubjectPromptAssembly, promptSourceMapSchema, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";

import { directorHash, projectDirector } from "../director.js";
import type { CanvasOperation } from "../../canvas/project-ops.js";
import { type EditContext, type Op, record, patchDirectorSource } from "./contract.js";

export function writeClipPrompt(
    draft: EpisodeProductionData,
    op: Op<"set_director_clip_prompt">,
    ctx: Pick<EditContext, "canvasId" | "db" | "canvasCommits" | "owner">,
) {
    // 显式授权的"人工 Ref2VA 稿回写"：把外部写好的正式提示词写入 Clip。
    // 身份与归属先校验；保留 projection.fieldHashes 不动，使后续编译的三方合并
    // （mergeDirectorInput / hasManualProjectionEdits）识别为人工改动并保留该 prompt。
    const canvasId = ctx.canvasId(), project = canvasId && ctx.db.getCanvasProject(canvasId);
    // canvasRevision 可选：省略时跳过乐观锁（confirmed 显式覆盖 + prompt 全文自带 + 重复写幂等），
    // 让一次 production_edit 可连续写多段而不被逐段推进的画布版本打断。
    if (!project || (op.canvasRevision !== undefined && Number(project.revision) !== op.canvasRevision)) throw new Error("画布版本已变化，请重新读取 revision 后提交");
    const canvasRevision = Number(project.revision);
    const { operation, targetId } = planClipPromptWrite(draft, op, project.nodes);
    ctx.db.applyCanvasProjectOperations(project.id, canvasRevision, [operation], {
        runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
        source: { kind: "system", clientId: "production:set-clip-prompt", label: "写入人工 Ref2VA 提示词" },
    });
    // Only episode-owned edits have a pipeline row. A standalone canvas can share an ID with an unrelated episode.
    if (ctx.owner.kind === "episode") completeAuthorizedPromptWrite(ctx.db.db, ctx.owner.id, targetId);
}

export function planClipPromptWrite(
    draft: EpisodeProductionData,
    op: Op<"set_director_clip_prompt">,
    nodes: unknown,
): { operation: CanvasOperation; targetId: string } {
    // shotId 快捷路径：服务端按 clipGroups 的 shotIds 解析该镜所在 Clip，免让调用方先读画布拿 nodeId/segmentId。
    let nodeId = op.nodeId, segmentId = op.segmentId;
    if (!nodeId || !segmentId) {
        if (!op.shotId) throw new Error("set_director_clip_prompt 需要 shotId，或显式 nodeId + segmentId");
        const group = draft.clipGroups.find(item => Array.isArray(item.shotIds) && item.shotIds.includes(String(op.shotId)));
        if (!group?.nodeId || !group.segmentId) throw new Error(`Shot ${op.shotId} 当前不在任何 Clip 段，请显式传 nodeId + segmentId`);
        nodeId = group.nodeId; segmentId = group.segmentId;
    }
    const node = clipRows(nodes).find(node => node.id === nodeId);
    const segment = clipRows(record(node?.metadata).segments).find(row => row.id === segmentId);
    if (!segment) throw new Error("目标 H3 Clip 不存在");
    const projection = record(segment.productionClipProjection);
    if (!projection?.targetId || !draft.clipGroups.some(group => group.id === projection.targetId && group.nodeId === nodeId && group.segmentId === segmentId)) {
        throw new Error("目标 Clip 未绑定当前制作稿段，拒绝写入");
    }
    if (typeof op.prompt !== "string" || !op.prompt.trim()) throw new Error("prompt 必须为非空字符串");
    // runtimeWrite 提交不走 editorialBefore 脏标比较：已出片的 Clip 正文被改写时必须就地标
    // inputOutdated，段卡才会立即显示「视频需重新生成（输入已更改）」；无视频或正文未变则不动。
    const promptDirty = Boolean(segment.resultStorageKey) && String(segment.prompt || "") !== op.prompt;
    // 本路径是显式授权的人工 Ref2VA 回写：正文随写入时源稿哈希与人工标记落画布段，撰写终态同步落状态表 ready。
    // 不落表则上一轮级联的 stale 永久残留——段卡在新鲜授权写入后仍误报「提示词已过期」（写入路径与状态表脱节）。
    // 注意：同批次若还改了源稿，提交收尾的输入差异级联会按保守语义把本段重新标 stale（写在先、级联在后）。
    const sourceHashAtWrite = String(draft.director?.sourceHash || "");
    return {
        targetId: String(projection.targetId),
        operation: {
            type: "update_h3_segment", nodeId, segmentId,
            patch: {
                prompt: op.prompt,
                ...(sourceHashAtWrite ? { promptSourceHash: sourceHashAtWrite } : {}),
                promptCustom: true,
                ...(promptDirty ? { inputOutdated: true } : {}),
            },
        },
    };
}

export function adoptFields(
    draft: EpisodeProductionData,
    op: Op<"adopt_director_fields">,
    ctx: Pick<EditContext, "canvasId" | "db" | "canvasCommits">,
) {
    const canvasId = ctx.canvasId(), project = canvasId && ctx.db.getCanvasProject(canvasId);
    if (!project || Number(project.revision) !== op.canvasRevision) throw new Error("画布版本已变化，请重新读取差异");
    const node = (project.nodes as any[]).find(node => node.id === op.nodeId);
    const current = op.segmentId ? node?.metadata?.segments?.find((segment: any) => segment.id === op.segmentId) : node?.metadata;
    const projection = op.segmentId ? current?.productionClipProjection : current?.productionImageProjection;
    if (!projection || projection.targetId !== op.targetId) throw new Error("目标导演基线不属于当前对象");
    const owned = op.segmentId ? draft.clipGroups.some(group => group.id === op.targetId && group.nodeId === op.nodeId && group.segmentId === op.segmentId)
        : Object.entries(draft.director?.assets || {}).some(([id, asset]) => id === op.targetId && (asset.nodeId === op.nodeId || projection.sourceNodeId === op.nodeId));
    if (!owned) throw new Error("导演字段采用目标归属无效");
    const adopted = adoptedDirectorFields(current, projection, op.fields);
    const referenceIds = adopted.patch.referenceNodeIds;
    delete adopted.patch.referenceNodeIds;
    const operations: CanvasOperation[] = [op.segmentId
        ? { type: "update_h3_segment", nodeId: op.nodeId, segmentId: op.segmentId, ...adopted }
        : { type: "update_node", id: op.nodeId, metadata: adopted.patch, metadataDelete: adopted.patchDelete }];
    if (Array.isArray(referenceIds)) {
        const sourceId = projection.sourceNodeId || op.nodeId;
        const incoming = (project.connections as any[]).filter(edge => edge.toNodeId === sourceId);
        if (incoming.length) operations.push({ type: "delete_connections", ids: incoming.map(edge => edge.id) });
        referenceIds.forEach((fromNodeId, order) => operations.push({ type: "connect_nodes", id: `adopt-${crypto.randomUUID()}`, fromNodeId, toNodeId: sourceId, order }));
    }
    ctx.db.applyCanvasProjectOperations(project.id, op.canvasRevision, operations, { runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits, source: { kind: "system", clientId: "production:adopt", label: "采用选定导演字段" } });
}

export function adoptClipStyle(
    draft: EpisodeProductionData,
    op: Op<"adopt_director_clip_style">,
    ctx: Pick<EditContext, "canvasId" | "db">,
) {
    if (!draft.director) throw new Error("缺少正式导演源稿");
    const canvasId = ctx.canvasId();
    const project = canvasId && ctx.db.getCanvasProject(canvasId);
    if (!project || Number(project.revision) !== op.canvasRevision) throw new Error("画布版本已变化，请重新读取用户修改后再采用");
    const group = draft.clipGroups.find(group => group.id === op.targetId);
    if (!group || group.nodeId !== op.nodeId || group.segmentId !== op.segmentId) throw new Error("待采用的 Clip 不属于该正式目标");
    const node = (project.nodes as any[]).find(node => node.id === op.nodeId);
    const nodeClips = record(node?.metadata).segments;
    const clip = (Array.isArray(nodeClips) ? nodeClips : []).find((clip: any) => clip.id === op.segmentId);
    if (!clip || (clip.styleTemplateId ?? null) !== op.styleTemplateId) throw new Error("Clip 风格已变化，请重新核对用户修改");
    patchDirectorSource(draft.director, "segment", op.targetId, { styleTemplateId: op.styleTemplateId });
    projectDirector(draft);
}

export function reverseSyncPrompt(
    draft: EpisodeProductionData,
    op: Op<"reverse_sync_director_prompt">,
    ctx: Pick<EditContext, "canvasId" | "db">,
) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: Prompt 反向同步仅适用于 Subject Prompt v2");
    if (draft.director.sourceHash !== op.sourceHash) throw new Error("PROMPT_REVERSE_SYNC_STALE_SOURCE: 源稿版本已变化，保留人工 Prompt 并重新读取差异");
    const artifact = draft.director.artifacts.find(item => item.id === op.artifactId && item.kind === "h3" && item.targetId === op.segmentId);
    if (!artifact || artifact.status !== "ready" || !currentCompilationArtifact(draft.director, artifact) || artifact.sha256 !== op.basePromptHash || artifact.sourceHash !== op.sourceHash) throw new Error("PROMPT_REVERSE_SYNC_BASELINE_MISMATCH: 编译基线已变化，保留人工 Prompt 并重新读取差异");
    const ownerCanvasId = ctx.canvasId();
    const project = ownerCanvasId && ctx.db.getCanvasProject(ownerCanvasId);
    if (!project || Number(project.revision || 0) !== op.canvasRevision) throw new Error("PROMPT_REVERSE_SYNC_CANVAS_STALE: 画布已变化，保留人工 Prompt 并重新读取差异");
    const group = draft.clipGroups.find(item => item.id === op.segmentId);
    const node = group?.nodeId ? (project.nodes as Record<string, any>[] || []).find(item => item.id === group.nodeId) : undefined;
    const currentClip = (record(node?.metadata).segments as Record<string, any>[] || []).find(item => item.id === group?.segmentId);
    const projection = record(currentClip?.productionClipProjection);
    if (!group || !currentClip || projection.targetId !== group.id || currentClip.prompt !== op.prompt) throw new Error("PROMPT_REVERSE_SYNC_CANVAS_CONFLICT: 画布 Prompt 或 Clip 归属已变化，保留当前内容并重新读取差异");
    const sourceMapValue = (artifact.receipt as Record<string, any>).sourceMap;
    const checkedSourceMap = promptSourceMapSchema.safeParse(sourceMapValue);
    if (!checkedSourceMap.success || !checkedSourceMap.data.entries.length) {
        throw new Error("PROMPT_SOURCE_MAP_UNAVAILABLE: 当前激活编译器没有提供字段级 SourceMap；人工 Prompt 仍保留在画布，未猜测回写源稿");
    }
    const sourceMap = checkedSourceMap.data as PromptSourceMap;
    if (sourceMap.segmentId !== op.segmentId || sourceMap.sourceHash !== op.sourceHash || sourceMap.promptHash !== op.basePromptHash) throw new Error("PROMPT_REVERSE_SYNC_MAP_STALE: SourceMap 与编译基线不匹配，保留人工 Prompt");
    const result = reverseSyncPromptEdit(artifact.prompt, op.prompt, sourceMap);
    if (!result.changed) return;
    preserveCompilationProvenance(draft.director);
    if (result.sourceKind === "shot") {
        const shot = clipRows(draft.director.source.shots).find(item => item.id === result.sourceId);
        if (result.field === "camera.editorial_reason") {
            const camera = shot?.camera && typeof shot.camera === "object" && !Array.isArray(shot.camera) ? shot.camera as Record<string, any> : undefined;
            if (!camera || typeof camera.editorial_reason !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指摄影字段已变化或不可编辑，保留人工 Prompt");
            camera.editorial_reason = result.value;
        } else {
            if (!shot || typeof shot[result.field] !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指 Shot 字段已变化或不可编辑，保留人工 Prompt");
            shot[result.field] = result.value;
        }
    } else {
        const utterance = clipRows(draft.director.source.utterances).find(item => item.id === result.sourceId);
        if (!utterance || typeof utterance.text !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指对白已变化，保留人工 Prompt");
        utterance.text = result.value;
    }
    draft.director.sourceHash = directorHash(draft.director.source);
    draft.director.artifacts = draft.director.artifacts.map(item => item.status === "ready" && !currentCompilationArtifact(draft.director!, item) ? { ...item, status: "stale" as const } : item);
    draft.director.executionAuthorized = false;
    projectDirector(draft);
}

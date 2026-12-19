import { compileReferenceSubmission, type CompiledReference } from "@basketikun/canvas-agent/reference-contract";
import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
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

/** 手写整段提示词写入前，按本段实际参考绑定把缺失的 <Picture N> 标签补进正文（权威编译边界）。
 *  只补确实绑定的图片槽位（顺序=referenceOrder→绑定数组序→编译 ordinal）；已存在的标签原样保留，
 *  重复写入不重复插入。无图片绑定或模式为 T2V 时不注入（T2V 本就不提交参考素材）。
 *  补不齐（编译引用缺媒体等）时返回原样，交由体检/编译校验明确报错，不伪造标签指向不存在的绑定。 */
export function ensurePictureTagsForBindings(prompt: string, references: CompiledReference[]): string {
    const text = String(prompt || "");
    const images = references.filter(reference => reference.mediaType === "image")
        .sort((a, b) => a.ordinal - b.ordinal);
    if (!images.length) return text;
    const missing = images.filter(reference => !new RegExp(`<Picture\\s+${reference.ordinal}\\s*>`, "i").test(text));
    if (!missing.length) return text;
    const legend = missing.map(reference => `<Picture ${reference.ordinal}> ${String(reference.label || "").replace(/^\s*<Picture\s+\d+>\s*/, "").trim() || "参考图"}`).join("；");
    const header = `参考图对应：${legend}。`;
    return text.trim() ? `${header}\n${text}` : header;
}

export function withPictureTagsForSegment(project: Record<string, unknown>, segment: Record<string, unknown>, prompt: string): string {
    const taskMode = String(segment.taskMode || segment.mode || "").toLowerCase();
    if (taskMode === "t2v") return prompt;
    try {
        const compiled = compileReferenceSubmission(project, { ...segment, prompt });
        return ensurePictureTagsForBindings(prompt, compiled.references);
    } catch {
        return prompt;
    }
}

export function writeClipPrompt(
    draft: EpisodeProductionData,
    op: Op<"set_director_clip_prompt">,
    ctx: Pick<EditContext, "canvasId" | "db" | "canvasCommits" | "owner" | "repairClipPromptTarget" | "noteClipPromptWrite">,
) {
    // 显式授权的"人工 Ref2VA 稿回写"：把外部写好的正式提示词写入 Clip。
    // 身份与归属先校验；保留 projection.fieldHashes 不动，使后续编译的三方合并
    // （mergeDirectorInput / hasManualProjectionEdits）识别为人工改动并保留该 prompt。
    const canvasId = ctx.canvasId();
    let project = canvasId ? ctx.db.getCanvasProject(canvasId) : undefined;
    // canvasRevision 可选：省略时跳过乐观锁（confirmed 显式覆盖 + prompt 全文自带 + 重复写幂等），
    // 让一次 production_edit 可连续写多段而不被逐段推进的画布版本打断。
    if (op.canvasRevision !== undefined && (!project || Number(project.revision) !== op.canvasRevision)) throw new Error("画布版本已变化，请重新读取 revision 后提交");
    // Only a complete, authorized write by Shot may recover a missing projection.
    // A physical address or a text replacement must keep its original CAS target.
    if (op.shotId && !op.nodeId && !op.segmentId && typeof op.prompt === "string" && !op.replacements
        && op.allowDirectClipEdit === true && op.reason?.trim()) {
        ctx.repairClipPromptTarget(draft, op.shotId);
        const repairedCanvasId = ctx.canvasId();
        project = repairedCanvasId ? ctx.db.getCanvasProject(repairedCanvasId) : undefined;
    }
    if (!project) throw new Error("制作画布不存在");
    const canvasRevision = Number(project.revision);
    const { operation, targetId } = planClipPromptWrite(draft, op, project);
    ctx.db.applyCanvasProjectOperations(project.id, canvasRevision, [operation], {
        runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
        source: { kind: "system", clientId: "production:set-clip-prompt", label: "写入人工 Ref2VA 提示词" },
    });
    // Only episode-owned edits have a pipeline row. A standalone canvas can share an ID with an unrelated episode.
    if (ctx.owner.kind === "episode" && operation.type === "update_h3_segment") {
        completeAuthorizedPromptWrite(ctx.db.db, ctx.owner.id, targetId);
        const patch = record(operation.patch);
        ctx.noteClipPromptWrite(targetId, String(patch.prompt), String(patch.promptSourceHash || ""));
    }
}

export function planClipPromptWrite(
    draft: EpisodeProductionData,
    op: Op<"set_director_clip_prompt">,
    project: Record<string, unknown>,
): { operation: CanvasOperation; targetId: string } {
    // shotId 快捷路径：服务端按 clipGroups 的 shotIds 解析该镜所在 Clip，免让调用方先读画布拿 nodeId/segmentId。
    let nodeId = op.nodeId, segmentId = op.segmentId;
    if (!nodeId || !segmentId) {
        if (!op.shotId) throw new Error("set_director_clip_prompt 需要 shotId，或显式 nodeId + segmentId");
        const group = draft.clipGroups.find(item => Array.isArray(item.shotIds) && item.shotIds.includes(String(op.shotId)));
        if (!group?.nodeId || !group.segmentId) throw new Error(`Shot ${op.shotId} 当前不在任何 Clip 段，请显式传 nodeId + segmentId`);
        nodeId = group.nodeId; segmentId = group.segmentId;
    }
    const node = clipRows(project.nodes).find(node => node.id === nodeId);
    const segment = clipRows(record(node?.metadata).segments).find(row => row.id === segmentId);
    if (!segment) throw new Error("目标 H3 Clip 不存在");
    const projection = record(segment.productionClipProjection);
    if (!projection?.targetId || !draft.clipGroups.some(group => group.id === projection.targetId && group.nodeId === nodeId && group.segmentId === segmentId)) {
        throw new Error("目标 Clip 未绑定当前制作稿段，拒绝写入");
    }
    // 直改熔断：正式制作 Clip 默认拒绝直改正文（台词真源在源稿，直改必造成双写）。
    // 显式 allowDirectClipEdit + reason 才放行；放行回执标 source=direct_clip_edit（见 submit 收尾标记）。
    const directOverride = (op as { allowDirectClipEdit?: unknown; reason?: unknown });
    if (directOverride.allowDirectClipEdit !== true || typeof directOverride.reason !== "string" || !directOverride.reason.trim()) {
    throw Object.assign(new Error("DIRECT_CLIP_EDIT_BLOCKED: 正式制作 Clip 禁止直改（台词真源是源稿，请先用 production_patch_lines 修改源稿）"), {
    code: "DIRECT_CLIP_EDIT_BLOCKED",
    suggestedAction: { tool: "production_patch_lines", message: "改源稿对白后用 production_edit 的 set_director_clip_prompt 更新正式 Clip 正文；确需直接修改 H3 时传 allowDirectClipEdit:true + reason（>=8 字）" },
    details: { segmentId, nodeId, targetId: String(projection.targetId) },
    });
    }
    if (typeof op.prompt !== "string" && !Array.isArray((op as { replacements?: unknown }).replacements)) throw new Error("prompt 必须为非空字符串（或改用 replacements 原子补丁模式）");
    if (typeof op.prompt === "string" && Array.isArray((op as { replacements?: unknown }).replacements)) throw new Error("prompt 与 replacements 互斥，请二选一");
    // 原子补丁模式：每项要求 oldText 唯一命中，0/多命中拒写；expectedRevision 做画布 CAS。
    let resolvedPrompt = op.prompt as string;
    if (Array.isArray((op as { replacements?: unknown }).replacements)) {
        const expRev = (op as { expectedRevision?: number }).expectedRevision;
        if (expRev !== undefined && Number(expRev) !== Number(project.revision)) {
            throw Object.assign(new Error(`画布版本冲突：expectedRevision=${String(expRev)}，当前 revision=${Number(project.revision)}`), { code: "REVISION_CONFLICT", expectedRevision: Number(expRev), actualRevision: Number(project.revision) });
        }
        const current = String(segment.prompt || "");
        let nextText = current;
        for (const item of (op as unknown as { replacements: Array<{ oldText: string; newText: string }> }).replacements) {
            const oldText = String(item.oldText || ""), newText = String(item.newText ?? "");
            if (!oldText || oldText === newText) throw new Error("replacements 每项需要非空 oldText 且与 newText 不同");
            const first = nextText.indexOf(oldText);
            const matches = first < 0 ? 0 : nextText.split(oldText).length - 1;
            if (matches !== 1) {
                throw Object.assign(new Error(`精确替换命中次数不符：oldText 命中=${matches}（要求唯一命中 1）`), { code: "EDIT_TARGET_MISMATCH", expectedMatches: 1, actualMatches: matches, details: { nodeId, segmentId, field: "prompt", oldTextPreview: oldText.slice(0, 80) } });
            }
            nextText = nextText.slice(0, first) + newText + nextText.slice(first + oldText.length);
        }
        resolvedPrompt = nextText;
        // 事务内 CAS：expectedFields 锁正文基线，revision 已在上方比对（同事务内一致）。
    }
    // 已绑定参考图但手写正文无对应 <Picture N> 标签时，在权威写入边界按编译序补齐标签，
    // 使正式提交提示词真实包含标签且与绑定顺序一致；已含标签则原样（重复写入幂等）。
    resolvedPrompt = withPictureTagsForSegment(project as Record<string, unknown>, segment as Record<string, unknown>, resolvedPrompt);
    // 六段完整性闸（写回点，与直写 ops 同判据 validateH3SixSectionPrompt）：
    // 本路径是正式 Clip 人工回写（写入方非编译应用——编译应用走 clip-inputs 投影，不经此点），
    // resolvedPrompt（含 replacements 原子补丁的结果）必须六段完整；失败拒写并透传 code，
    // 段上正文保持不变。注：withPictureTagsForSegment 只在正文前补参考图图例行，不影响六段段名校验。
    {
        const sixSection = validateH3SixSectionPrompt(resolvedPrompt);
        if (!sixSection.ok) {
            throw Object.assign(new Error(`${sixSection.error}；set_director_clip_prompt 拒绝写入正式 Clip（段 ${segmentId}）`), {
                code: "PROMPT_INCOMPLETE_H3_SIX_SECTION",
                nodeId, segmentId,
                targetId: String(projection.targetId),
                missing: sixSection.missing,
                placeholders: sixSection.placeholders,
            });
        }
    }
    // runtimeWrite 提交不走 editorialBefore 脏标比较：已出片的 Clip 正文被改写时必须就地标
    // inputOutdated，段卡才会立即显示「视频需重新生成（输入已更改）」；无视频或正文未变则不动。
    const promptDirty = Boolean(segment.resultStorageKey) && String(segment.prompt || "") !== resolvedPrompt;
    // 本路径是显式授权的人工 Ref2VA 回写：正文随写入时源稿哈希与人工标记落画布段，撰写终态同步落状态表 ready。
    // 不落表则上一轮级联的 stale 永久残留——段卡在新鲜授权写入后仍误报「提示词已过期」（写入路径与状态表脱节）。
    // 同批编辑在收尾按最终源稿哈希和实际写入内容复核，后续源稿变化仍会使正文过期。
    const sourceHashAtWrite = String(draft.director?.sourceHash || "");
    return {
        targetId: String(projection.targetId),
        operation: {
            type: "update_h3_segment", nodeId, segmentId,
            ...(op.replacements ? { expectedFields: { prompt: String(segment.prompt || "") } } : {}),
            patch: {
                prompt: resolvedPrompt,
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

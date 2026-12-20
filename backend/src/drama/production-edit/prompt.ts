import { authoredPromptForWrite, compileReferenceSubmission, noDialogue, type CompiledReference } from "@basketikun/canvas-agent/reference-contract";
import { formalClipScheduleIssue, projectWriterDialogue, validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import { extractClipDialogues } from "@basketikun/canvas-agent/drama/production-lines";
import { remapEditedClipPictureTags } from "../clip-inputs.js";
import { matchesSourceClipTiming, sourceClipTiming } from "../clip-timing.js";
import { segmentExecutionIndex } from "../segment-execution.js";
import { clipShots, rows as clipRows } from "../clip-storyboard.js";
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
    const outsideDialogue = noDialogue(text);
    const missing = images.filter(reference => !new RegExp(`<Picture\\s+${reference.ordinal}\\s*>`, "i").test(outsideDialogue));
    if (!missing.length) return text;
    const legend = missing.map(reference => `<Picture ${reference.ordinal}> ${String(reference.label || "").replace(/^\s*<Picture\s+\d+>\s*/, "").trim() || "参考图"}`).join("；");
    const header = `参考图对应：${legend}。`;
    return text.trim() ? `${header}\n${text}` : header;
}

/** A generated slot legend is a catalog, not an authored instruction to keep every image. */
export function remapPromptAfterReferenceEdit(
    project: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>,
): string {
    const prompt = typeof previous.prompt === "string" ? previous.prompt : "";
    if (prompt.startsWith("参考图对应：")) {
        const newline = prompt.indexOf("\n");
        const body = newline < 0 ? "" : prompt.slice(newline + 1);
        const previousSlots = compileReferenceSubmission(project, { ...previous, prompt: "" }).references;
        // Leave edited or handwritten headers subject to normal identity checks.
        if (ensurePictureTagsForBindings(body, previousSlots) === prompt) {
            const remapped = remapEditedClipPictureTags(project, { ...previous, prompt: body }, next);
            const nextSlots = compileReferenceSubmission(project, { ...next, prompt: "" }).references;
            return ensurePictureTagsForBindings(remapped, nextSlots);
        }
    }
    return remapEditedClipPictureTags(project, previous, next);
}

export function withPictureTagsForSegment(project: Record<string, unknown>, segment: Record<string, unknown>, prompt: string, nodeId?: string): string {
    const taskMode = String(segment.taskMode || segment.mode || "").toLowerCase();
    if (taskMode === "t2v") return prompt;
    const compiled = compileReferenceSubmission(project, { ...segment, prompt }, { strictAuthoredReferences: true });
    const authored = authoredPromptForWrite(compiled, nodeId ? { projectId: String(project.id), nodeId, segmentId: String(segment.id) } : undefined);
    // Prepend only references genuinely missing from the accepted editable text.
    // Never append an old slot legend to an unresolved/mismatched definition, or
    // persist the runtime compiler's generated costume and storyboard prose.
    return ensurePictureTagsForBindings(authored, compiled.references);
}

type WriteContext = Pick<EditContext, "canvasId" | "db" | "canvasCommits" | "owner" | "repairClipPromptTarget" | "noteClipPromptWrite" | "productionRevision" | "hasClipHistory">;
type PromptOp = Op<"set_director_clip_prompt">;

function promptTarget(draft: EpisodeProductionData, op: PromptOp, ctx: WriteContext) {
    const groups = draft.clipGroups.filter(group => op.shotId ? group.shotIds.includes(op.shotId)
        : group.nodeId === op.nodeId && group.segmentId === op.segmentId);
    if (groups.length === 1) return groups[0];
    const message = groups.length ? "目标未唯一归属正式 Clip，请先核对源稿镜头分组" : `目标 ${op.shotId || `${op.nodeId}/${op.segmentId}`} 未绑定当前制作稿段，请先核对正式镜头分组`;
    throw Object.assign(new Error(message), { code: groups.length ? "CLIP_TARGET_AMBIGUOUS" : "CLIP_TARGET_UNKNOWN",
        suggestedAction: { tool: "production_get", input: { ...ctx.owner, view: "numbering" }, message } });
}

function missingClip(ctx: WriteContext, targetId: string): never {
    const target = `segment:${targetId}`;
    const message = `目标 H3 Clip 不存在；用 production_prepare_targets 准备 ${target} 后重试本次写入`;
    throw Object.assign(new Error(message), { code: "CLIP_NOT_ON_CANVAS", suggestedAction: {
        tool: "production_prepare_targets", input: { ...ctx.owner, expectedRevision: ctx.productionRevision, targets: [target], operationId: crypto.randomUUID() }, message,
    } });
}

export function writeClipPrompt(
    draft: EpisodeProductionData,
    op: Op<"set_director_clip_prompt">,
    ctx: WriteContext,
) {
    // 显式授权的"人工 Ref2VA 稿回写"：把外部写好的正式提示词写入 Clip。
    // 身份与归属先校验；保留 projection.fieldHashes 不动，使后续编译的三方合并
    // （mergeDirectorInput / hasManualProjectionEdits）识别为人工改动并保留该 prompt。
    const canvasId = ctx.canvasId();
    let project = canvasId ? ctx.db.getCanvasProject(canvasId) : undefined;
    // canvasRevision 可选：省略时跳过乐观锁（confirmed 显式覆盖 + prompt 全文自带 + 重复写幂等），
    // 让一次 production_edit 可连续写多段而不被逐段推进的画布版本打断。
    if (op.canvasRevision !== undefined && (!project || Number(project.revision) !== op.canvasRevision)) throw new Error("画布版本已变化，请重新读取 revision 后提交");
    const group = promptTarget(draft, op, ctx);
    // Only a complete, authorized write by Shot may recover a missing projection.
    // A physical address or a text replacement must keep its original CAS target.
    if (op.shotId && !op.nodeId && !op.segmentId && typeof op.prompt === "string" && !op.replacements
        && op.allowDirectClipEdit === true && op.reason?.trim()) {
        ctx.repairClipPromptTarget(draft, op.shotId);
        const repairedCanvasId = ctx.canvasId();
        project = repairedCanvasId ? ctx.db.getCanvasProject(repairedCanvasId) : undefined;
    }
    if (!project) missingClip(ctx, group.id);
    const canvasRevision = Number(project.revision);
    const { operation, targetId } = planClipPromptWrite(draft, op, project, group, ctx);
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

function planClipPromptWrite(
    draft: EpisodeProductionData, op: PromptOp, project: Record<string, unknown>,
    group: EpisodeProductionData["clipGroups"][number], ctx: WriteContext,
): { operation: CanvasOperation; targetId: string } {
    const { nodeId, segmentId, id: targetId } = group;
    const index = segmentExecutionIndex(project.nodes, ctx.owner, { targetIds: new Set([targetId]) });
    if (index.ambiguous.has(targetId)) throw Object.assign(new Error(`正式 Clip ${targetId} 在画布上有多个落点，请先核对归属`), { code: "CLIP_TARGET_AMBIGUOUS" });
    const target = index.byTarget.get(targetId);
    if (!target || !nodeId || !segmentId) missingClip(ctx, targetId);
    if (target.nodeId !== nodeId || target.segmentId !== segmentId) throw new Error("目标 Clip 未绑定当前制作稿段，拒绝写入");
    const segment = target.clip;
    // Writes by physical address and atomic replacements cannot rebind a Clip as a side effect.
    // A valid prompt must not mark the wrong Shot schedule ready; preparing aligns the existing target first.
    if (draft.director && isSubjectPromptAssembly(draft.director.source)
        && !matchesSourceClipTiming(segment, sourceClipTiming(draft.director.source, group))) {
        const message = `Clip ${targetId} 的画布镜头或逐镜时长与源稿不一致；请先用 production_prepare_targets 对齐该 Clip 后再写入。`;
        throw Object.assign(new Error(message), { code: "CLIP_SHOT_BINDING_MISMATCH", suggestedAction: {
            tool: "production_prepare_targets", input: { ...ctx.owner, expectedRevision: ctx.productionRevision,
                targets: [`segment:${targetId}`], operationId: crypto.randomUUID() }, message,
        } });
    }
    if (segment.sourceShotId && segment.sourceShotId !== group.shotIds.join("~") && op.allowDirectClipEdit !== true)
        throw Object.assign(new Error(`Clip ${targetId} 的画布镜头分组与源稿不一致；请先核对该 Clip 的分组`), { code: "CLIP_SHOT_BINDING_MISMATCH" });
    // Projection membership establishes identity, not publication. Only the first
    // whole prompt on a verified blank, unused draft Clip is ordinary authoring.
    const override = op.allowDirectClipEdit === true && (op.reason?.trim().length ?? 0) >= 8;
    if (!override) {
        const fresh = op.allowDirectClipEdit !== true && typeof op.prompt === "string" && Boolean(op.prompt.trim())
            && !op.replacements && draft.director && isSubjectPromptAssembly(draft.director.source)
            && !String(segment.prompt ?? "").trim() && !segment.promptCustom && !segment.promptSourceHash
            && !group.selectedResult && !segment.result && !segment.resultStorageKey && !segment.generationLogId
            && !segment.archivedResultOrigin && !segment.firstPassReady && !segment.firstPassStorageKey && !segment.firstPassResult
            && !(Array.isArray(segment.results) && segment.results.length)
            && !segment.runtimeTaskId && !segment.parentTaskId && (!segment.status || segment.status === "idle")
            && !ctx.hasClipHistory(targetId);
        if (!fresh) {
            const message = "正式 Clip 已有内容、发布或执行记录，或无法确认是首次写入。修改正文请用 production_edit 的 set_director_clip_prompt，显式传 allowDirectClipEdit:true 和至少 8 字的 reason；仅修改源稿对白才使用对白编辑。";
            throw Object.assign(new Error(`DIRECT_CLIP_EDIT_BLOCKED: ${message}`), { code: "DIRECT_CLIP_EDIT_BLOCKED",
                suggestedAction: { tool: "production_edit", message }, details: { segmentId, nodeId, targetId } });
        }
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
    resolvedPrompt = withPictureTagsForSegment(project as Record<string, unknown>, { ...segment, productionClipProjection: { ...record(segment.productionClipProjection), targetId } }, resolvedPrompt, nodeId);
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
                targetId,
                missing: sixSection.missing,
                placeholders: sixSection.placeholders,
            });
        }
    }
    const schedule = formalClipScheduleIssue(draft.director?.source, targetId, resolvedPrompt);
    if (schedule) throw Object.assign(new Error(schedule.message), { code: schedule.code, nodeId, segmentId, targetId });
    // The ordinary first-write route requires the exact dialogue used by the Studio
    // writer. Explicit audited repairs keep their existing validation contract.
    if (!override && draft.director) {
        const source = draft.director.source;
        const { shots } = clipShots(draft.director, targetId);
        const expected = projectWriterDialogue(source, shots, Number(source.fps_num || 24) / Number(source.fps_den || 1))
            .flatMap(shot => shot.dialogues.map(line => line.text.trim()));
        const actual = extractClipDialogues(resolvedPrompt);
        if (actual.malformed || actual.lines.length !== expected.length || actual.lines.some((line, i) => line.trim() !== expected[i])) {
            throw Object.assign(new Error("CLIP_DIALOGUE_MISMATCH: 请按本段源稿顺序逐字写入 <d>[Chinese]对白</d>；如需改台词，请先编辑源稿对白"), { code: "CLIP_DIALOGUE_MISMATCH" });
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
        targetId,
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

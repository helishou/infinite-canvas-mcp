import crypto from "node:crypto";
import { isH3CanvasNode } from "@basketikun/canvas-agent/drama/segment-execution-targets";
export { isH3CanvasNode };
import { compactH3SegmentStarts } from "@basketikun/canvas-agent/runtime-fields";
import { characterReferenceUpdates, h3CharacterSourceFromNode, storyboardCuesForAuthoredEdit, referenceBindingsOf, referencePromptCorrectionPatch, referencePromptEditPatch, syncH3CharacterGroupSource } from "@basketikun/canvas-agent/reference-contract";
import { entityImageField, ENTITY_IMAGE_PROJECTION_FIELDS, normalizeEntityPrimaryMedia } from "@basketikun/canvas-agent/shared-asset-reference";
import { canvasNodeDefaultSize } from "@basketikun/canvas-agent/canvas/node-sizes";
import { canonicalH3TaskMode } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import { archivedSegmentError, enforceSegmentLockOnPatch, isSegmentInputLocked, protectLockedSegmentsInReplacement } from "./segment-input-lock.js";

const H3_REFERENCE_EDIT_FIELDS = ["referenceBindings", "referenceOrder", "h3CharacterGroups", "storyboardShots",
    "refItems", "refs", "storyboardModeEnabled", "storyboardCompositeEnabled"] as const;

export type CanvasOperation = Record<string, unknown> & { type: string };

export type CanvasOperationResult = {
    type: string;
    ok: boolean;
    createdNodeIds?: string[];
    deletedNodeIds?: string[];
    createdConnectionIds?: string[];
    deletedConnectionIds?: string[];
    deletedCount?: number;
    createdSegmentIds?: string[];
    updatedSegmentIds?: string[];
    deletedSegmentIds?: string[];
    insertedSegmentIndex?: number;
    skipped?: boolean;
};

/** 旧正文是否已经是六段式（含段名）。判据只看 subject_definitions: 段名出现，不做第二套正则。 */
export function isH3SixSectionPromptText(text: unknown): boolean {
    return typeof text === "string" && /^subject_definitions:/m.test(text);
}

/** 结构化「六段不完整」错误：code 供上层透传，message 点名缺段与占位符。整批 ops 在调用方事务内不落库。 */
export function promptIncompleteSixSectionError(detail: {
    nodeId: string;
    segmentId: string;
    missing: string[];
    placeholders: string[];
    message?: string;
}): Error {
    return Object.assign(new Error(detail.message || `PROMPT_INCOMPLETE_H3_SIX_SECTION: 缺段[${detail.missing.join(",") || "无"}] 占位符[${detail.placeholders.join(",") || "无"}]，拒绝写入正式 H3 段`), {
        code: "PROMPT_INCOMPLETE_H3_SIX_SECTION",
        nodeId: detail.nodeId,
        segmentId: detail.segmentId,
        missing: detail.missing,
        placeholders: detail.placeholders,
    });
}

/** Client-authored reference and prompt changes are saved together. Runtime
 * writebacks and committed replay already carry their own authoritative fields. */
function reconcileClientReferenceEdit(project: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>) {
    const refsChanged = H3_REFERENCE_EDIT_FIELDS.some(field => !sameValue(previous[field], next[field]));
    const promptChanged = next.prompt !== previous.prompt;
    const deferred = refsChanged ? referencePromptEditPatch(project, previous, { ...next, prompt: previous.prompt }) : {};
    if (!promptChanged) return deferred;
    // Apply a correction only to the actual client-authored prose, not to a
    // synthetic rewrite of the old prompt from the reference-only half.
    const changes = {
        ...deferred,
        ...referencePromptCorrectionPatch(project, { ...next, ...deferred, prompt: previous.prompt },
            typeof next.prompt === "string" ? next.prompt : ""),
    };
    delete changes.prompt;
    if (refsChanged) {
        delete changes.storyboardPromptCues;
        Object.assign(changes, storyboardCuesForAuthoredEdit(project, previous, next, String(next.prompt || "")));
    }
    return changes;
}

function reconcileClientReferenceRows(project: Record<string, unknown>, previousById: Map<string, Record<string, unknown>>, segments: Array<Record<string, unknown>>) {
    const edits = new Map<string, ReturnType<typeof reconcileClientReferenceEdit>>();
    for (const segment of segments) {
        const id = String(segment.id || "");
        const previous = previousById.get(id);
        if (!previous) continue; // imports/new rows have no earlier citation intent to preserve
        const patch = reconcileClientReferenceEdit(project, previous, segment);
        if (Object.keys(patch).length) edits.set(id, patch);
    }
    return edits;
}

/** 从节点 metadata 中拿到 segments 数组（不修改原对象）。 */
function segmentsOf(node: Record<string, unknown>): Array<Record<string, unknown>> {
    const metadata = recordOf(node.metadata);
    const segments = metadata.segments;
    return Array.isArray(segments) ? segments.map((item) => (item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : {})) : [];
}

/** 在 segments 中按 id 查找；找不到返回 -1。 */
function findSegmentIndex(segments: Array<Record<string, unknown>>, segmentId: string): number {
    return segments.findIndex((segment) => String(segment.id || "") === segmentId);
}

/**
 * 校验 update_node.metadata.segments 是否为「完整替换」：
 * 长度相同 + id 集合相同。任何不满足都直接抛错，强制所有写路径要么走 update_h3_segment 等细粒度 op，要么用 replace_h3_segments 显式做完整替换。
 *
 * 注意：节点首次构造 segments 必须走 add_node 携带完整 metadata，不能先 add_node(metadata:{}) 再 update_node.metadata.segments。
 */
function assertFullSegmentsReplacement(node: Record<string, unknown>, incomingSegments: Array<Record<string, unknown>>): void {
    const previousSegments = segmentsOf(node);
    const previousIds = new Set(previousSegments.map((segment) => String(segment.id || "")));
    const incomingIds = new Set(incomingSegments.map((segment) => String(segment.id || "")));
    if (previousIds.size !== incomingIds.size) {
        throw new Error(
            `metadata.segments 必须为完整数组（id 集合不同：旧 ${previousIds.size} 项 vs 新 ${incomingIds.size} 项）；请改用 update_h3_segment / add_h3_segment / delete_h3_segment 细粒度 op`,
        );
    }
    for (const id of previousIds) {
        if (!incomingIds.has(id)) {
            throw new Error(
                `metadata.segments 必须为完整数组（id ${id} 缺失）；请改用 update_h3_segment / add_h3_segment / delete_h3_segment 细粒度 op`,
            );
        }
    }
}

export function applyCanvasProjectOperations(project: Record<string, unknown>, operations: CanvasOperation[], options: { committedReplay?: boolean; derivedOperations?: CanvasOperation[]; sixSectionGate?: boolean; trackDraftReferenceEdits?: boolean; protectedPictureBindingIds?: readonly string[]; archivedBoundaryEdit?: boolean } = {}) {
    const nodes = nodesOf(project);
    const connections = connectionsOf(project);
    const results: CanvasOperationResult[] = [];
    // History replay submits a whole batch; live edits often submit a single
    // operation. Keep the first few probes linear so small changes do not pay
    // for indexing a large canvas. Never retain indexes between snapshots.
    const lookup = new BatchLookup(nodes, connections);
    const trackReferenceEdits = options.trackDraftReferenceEdits && !options.committedReplay;
    const protectedPictures = new Set(options.protectedPictureBindingIds || []);
    const isPinned = (item: Record<string,unknown>) => protectedPictures.has(String(item.pictureBindingId || ""))
        || recordOf(item.resultSelectionPolicy).mode === "selected_result";
    const previousH3Segments = new Map<string, Map<string, Record<string, unknown>>>();
    for (const operation of operations) {
        const touchesReferences = operation.type === "update_h3_segment" && Object.hasOwn(recordOf(operation.patch), "referenceBindings")
            || ["add_h3_segment", "replace_h3_segments"].includes(operation.type);
        const nodeId = operation.type === "update_node" && Object.hasOwn(recordOf(operation.metadata), "segments")
            ? String(operation.id || "")
            : touchesReferences ? String(operation.nodeId || "") : "";
        if (!nodeId || previousH3Segments.has(nodeId)) continue;
        const node = lookup.node(nodeId);
        if (isH3CanvasNode(node)) previousH3Segments.set(nodeId, new Map(segmentsOf(node!).map((segment) => [String(segment.id || ""), segment])));
    }

    for (const operation of operations) {
        const result: CanvasOperationResult = { type: operation.type, ok: true };
        const derived: CanvasOperation[] = [];
        if (!operation.type) throw new Error("画布操作缺少 type");

        if (operation.type === "text_suggestion") {
            // 候选存在独立表；日志重放只推进 revision，不污染画布节点快照。
        } else if (operation.type === "add_node") {
            const id = String(operation.id || `${String(operation.nodeType || "node")}-${crypto.randomUUID()}`);
            operation.id = id;
            if (lookup.node(id)) throw new Error(`节点已存在：${id}`);
            const entityType = String(operation.nodeType || "text");
            if (entityImageField(entityType)) {
                const metadata = recordOf(operation.metadata);
                // Promotion of an image-only result supplies a verified file but no matching outfit.
                const promotedImage = entityType === "character" && metadata.storageKey
                    && recordOf(metadata.sharedPromotionOrigin).sourceStorageKey === metadata.storageKey;
                operation.metadata = normalizeEntityPrimaryMedia(entityType, metadata, promotedImage ? "legacy" : "snapshot");
            }
            const defaultSize = canvasNodeDefaultSize(entityType);
            const width = Number(operation.width || defaultSize.width);
            const height = Number(operation.height || defaultSize.height);
            const hasExplicitPosition = operation.position !== undefined || operation.x !== undefined || operation.y !== undefined;
            const position = hasExplicitPosition
                ? operation.position || { x: Number(operation.x || 0), y: Number(operation.y || 0) }
                : nextUntakenNodePosition(nodes);
            const created: Record<string, unknown> = {
                id,
                type: String(operation.nodeType || "text"),
                title: String(operation.title || ""),
                position,
                width,
                height,
                metadata: operation.metadata || {},
            };
            // 节点数组顺序就是渲染层级（后者在上）。组需要垫在成员下面，所以允许显式插入位置。
            const requestedIndex = Number(operation.index);
            if (Number.isInteger(requestedIndex) && requestedIndex >= 0 && requestedIndex < nodes.length) nodes.splice(requestedIndex, 0, created);
            else nodes.push(created);
            lookup.addNode(id, created);
            const groupId = String(recordOf(created.metadata).groupId || "");
            if (groupId) syncOrderedGroupMembership(nodes, id);
            // An empty legacy group ID can still be present on an old snapshot.
            if (lookup.node(groupId) && orderedGroupForMember(nodes, created)) {
                operation.position = created.position;
                operation.width = Number(created.width);
                operation.height = Number(created.height);
            }
            result.createdNodeIds = [id];
        } else if (operation.type === "update_node") {
            const id = String(operation.id || "");
            const node = lookup.node(id);
            if (!node) throw new Error(`找不到节点：${id}`);
            const previousNode = { ...node, metadata: { ...recordOf(node.metadata) } };
            const previousGroupId = String(recordOf(node.metadata).groupId || "");
            Object.assign(node, operation.patch || {});
            if (String(node.id) !== id) lookup.resetNodes();
            // The browser omits metadata entirely when the only edit is removing an image.
            if (operation.metadata && typeof operation.metadata === "object" && !Array.isArray(operation.metadata)
                || Array.isArray(operation.metadataDelete) && operation.metadataDelete.length && entityImageField(String(node.type))) {
                const metadata = recordOf(node.metadata);
                let metadataPatch = recordOf(operation.metadata);
                if (Object.hasOwn(metadataPatch, "smartImageReferenceSelection")) {
                    const policy = recordOf(metadataPatch.smartImageReferenceSelection);
                    const images = Array.isArray(metadata.images) ? metadata.images as Array<Record<string, unknown>> : [];
                    if (node.type !== "config" || metadata.smart !== true || (metadata.generationMode || "image") !== "image"
                        || !["latest_success", "selected_result"].includes(String(policy.mode))
                        || Object.keys(policy).some(key => !["mode", "resultId"].includes(key))
                        || policy.mode === "latest_success" && Object.hasOwn(policy, "resultId")
                        || policy.mode === "selected_result" && !images.some(image => image.id === policy.resultId && image.status === "success" && image.storageKey)) {
                        throw new Error("SMART_IMAGE_REFERENCE_SELECTION_INVALID: 引用选择必须来自智能图片节点的成功归档结果");
                    }
                }
                // metadata.segments 在 update_node 中必须是「完整替换」（同长同 id 集合）。
                // 部分替换会冲突 MCP / 任务回写等并发写路径，强制改用 update_h3_segment 等细粒度 op。
                if (Object.prototype.hasOwnProperty.call(metadataPatch, "segments")) {
                    if (!isH3CanvasNode(node)) {
                        throw new Error("只有 H3 节点的 metadata.segments 允许在 update_node 中出现");
                    }
                    let incomingSegments = Array.isArray(metadataPatch.segments) ? metadataPatch.segments as Array<Record<string, unknown>> : [];
                    assertFullSegmentsReplacement(node, incomingSegments);
                    if (trackReferenceEdits) {
                        const previousById = new Map(segmentsOf(previousNode).map(segment => [String(segment.id), segment]));
                        const edits = reconcileClientReferenceRows(project, previousById, incomingSegments);
                        if (edits.size) {
                            incomingSegments = incomingSegments.map(segment => ({ ...segment, ...edits.get(String(segment.id)) }));
                            operation.metadata = { ...metadataPatch, segments: incomingSegments };
                        }
                    }
                    // 段输入锁：metadata.segments 整段替换同样不能改写已锁定段的创作输入（显式解锁除外）。
                    protectLockedSegmentsInReplacement(segmentsOf(node), incomingSegments, !options.committedReplay);
                    metadataPatch = { ...metadataPatch, segments: incomingSegments };
                    if(!options.committedReplay&&segmentsOf(node).some(s=>s.archived===true))operation.metadata=metadataPatch;
                }
                const imageField = entityImageField(String(node.type));
                if (imageField) {
                    const deleted = new Set((Array.isArray(operation.metadataDelete) ? operation.metadataDelete : []).map(String));
                    const touched = (key: string) => Object.hasOwn(metadataPatch, key) || deleted.has(key);
                    const ownerTouched = touched(imageField) || node.type === "character" && touched("characterPrimaryIndex");
                    const previewTouched = ENTITY_IMAGE_PROJECTION_FIELDS.some(touched);
                    if (ownerTouched || previewTouched) {
                        const candidate = { ...metadata, ...metadataPatch };
                        for (const key of deleted) delete candidate[key];
                        // Only the fields supplied by an old client may flow back into the owner.
                        if (!ownerTouched) for (const key of ENTITY_IMAGE_PROJECTION_FIELDS) {
                            if (deleted.has(key)) candidate[key] = undefined;
                            else if (!Object.hasOwn(metadataPatch, key)) delete candidate[key];
                        }
                        const normalized = normalizeEntityPrimaryMedia(String(node.type), candidate, ownerTouched ? "nested" : "preview");
                        const syncedFields: string[] = [imageField, ...ENTITY_IMAGE_PROJECTION_FIELDS];
                        if (node.type === "character") syncedFields.push("characterPrimaryIndex");
                        if (node.type === "scene" && !Object.hasOwn(normalized, "sceneImages")) syncedFields.push("sceneImages");
                        metadataPatch = { ...metadataPatch };
                        for (const key of syncedFields) {
                            if (Object.hasOwn(normalized, key)) {
                                metadataPatch[key] = normalized[key];
                                deleted.delete(key);
                            } else {
                                delete metadataPatch[key];
                                if (Object.hasOwn(metadata, key)) deleted.add(key);
                            }
                        }
                        operation.metadataDelete = [...deleted];
                        operation.metadata = metadataPatch;
                    }
                }
                node.metadata = { ...metadata, ...metadataPatch };
            }
            if (Array.isArray(operation.metadataDelete)) {
                const metadata = recordOf(node.metadata);
                for (const key of operation.metadataDelete.map(String)) delete metadata[key];
                node.metadata = metadata;
            }
            const nextGroupId = String(recordOf(node.metadata).groupId || "");
            if (previousGroupId !== nextGroupId) {
                syncOrderedGroupMembership(nodes, id, previousGroupId || undefined, Boolean((operation.patch as Record<string, unknown> | undefined)?.position));
            }
            if (!options.committedReplay) {
                for (const update of linkedCharacterPrimaryUpdate(previousNode, node, nodes)) {
                    const target = lookup.node(String(update.id || ""))!;
                    target.metadata = { ...recordOf(target.metadata), ...recordOf(update.metadata) };
                    derived.push(update);
                }
                for (const update of characterReferenceUpdates(previousNode, node, nodes)) {
                    const target = lookup.node(update.id)!;
                    target.metadata = { ...recordOf(target.metadata), ...update.metadata };
                    derived.push({ type: "update_node", ...update });
                }
                const source = h3CharacterSourceFromNode(node);
                if (source && JSON.stringify(source) !== JSON.stringify(h3CharacterSourceFromNode(previousNode))) {
                    for (const target of nodes.filter(isH3CanvasNode)) {
                        const segments = segmentsOf(target);
                        let changed = false;
                        for (const segment of segments) {
                            // 段输入锁：角色源节点同步不得改写锁定段的角色组/造型。
                            if (isSegmentInputLocked(segment) || segment.archived===true) continue;
                            const groups = recordOf(segment.h3CharacterGroups);
                            let nextGroups: Record<string, unknown> | undefined;
                            for (const [groupId, rawGroup] of Object.entries(groups)) {
                                const group = recordOf(rawGroup);
                                if (group.characterNodeId !== source.characterNodeId) continue;
                                let nextGroup = syncH3CharacterGroupSource(group as Parameters<typeof syncH3CharacterGroupSource>[0], source);
                                // A formal pinned outfit is not a catalog-following slot. Generic
                                // gallery updates run before the production-specific Clip ops.
                                const priorOutfits = Array.isArray(group.outfits) ? group.outfits.map(recordOf) : [];
                                const refs = Array.isArray(segment.referenceBindings) ? segment.referenceBindings.map(recordOf) : [];
                                const pinned = priorOutfits.filter(outfit => isPinned(outfit) || refs.some(ref => String(ref.groupId || "") === groupId
                                    && String(ref.outfitId || "") === String(outfit.id || "") && isPinned(ref)));
                                if (pinned.length) {
                                    const merged = recordOf(nextGroup || group);
                                    const nextOutfits = Array.isArray(merged.outfits) ? merged.outfits.map(recordOf) : [];
                                    // Restore exact pinned slots and retain the original relative order
                                    // of enabled outfits without dropping newly added disabled catalog rows.
                                    for (const pin of pinned) {
                                        const idx = nextOutfits.findIndex(outfit => outfit.id === pin.id);
                                        if (idx >= 0) nextOutfits[idx] = pin;
                                        else nextOutfits.splice(Math.max(0,priorOutfits.indexOf(pin)),0,pin);
                                    }
                                    nextGroup = { ...merged, outfits: nextOutfits } as unknown as typeof nextGroup;
                                }
                                if (nextGroup === group) continue;
                                nextGroups ||= { ...groups };
                                if (nextGroup) nextGroups[groupId] = nextGroup;
                                else delete nextGroups[groupId];
                            }
                            if (!nextGroups) continue;
                            segment.h3CharacterGroups = nextGroups;
                            changed = true;
                            derived.push({ type: "update_h3_segment", nodeId: String(target.id), segmentId: String(segment.id), patch: { h3CharacterGroups: nextGroups } });
                        }
                        if (changed) target.metadata = { ...recordOf(target.metadata), segments };
                    }
                }
                options.derivedOperations?.push(...derived);
            }
        } else if (operation.type === "update_h3_segment") {
            const nodeId = String(operation.nodeId || "");
            const segmentId = String(operation.segmentId || "");
            const patch = { ...recordOf(operation.patch) };
            if (Object.hasOwn(patch, "referenceBindings")) {
                patch.referenceBindings = dedupeH3ReferenceBindings(patch.referenceBindings);
            }
            if (!nodeId) throw new Error("update_h3_segment 缺少 nodeId");
            if (!segmentId) throw new Error("update_h3_segment 缺少 segmentId");
            const node = lookup.node(nodeId);
            if (!node) throw new Error(`找不到节点：${nodeId}`);
            if (!isH3CanvasNode(node)) throw new Error(`节点 ${nodeId} 不是 H3 节点，不能使用 update_h3_segment`);
            const segments = segmentsOf(node);
            const index = findSegmentIndex(segments, segmentId);
            if (index < 0) throw new Error(`节点 ${nodeId} 上找不到 segment ${segmentId}`);
            // 段输入锁：锁定段的创作输入与自动脏标在合并前剥离（显式解锁 op 放行全部字段）。
            const lockPatchDelete = Array.isArray(operation.patchDelete) ? operation.patchDelete as unknown[] : undefined;
            enforceSegmentLockOnPatch(segments[index], patch, lockPatchDelete, !options.committedReplay, options.archivedBoundaryEdit === true);
            operation.patch = patch;
            if (Object.hasOwn(patch, "taskMode") || Object.hasOwn(patch, "mode")) {
                const mode = canonicalH3TaskMode(Object.hasOwn(patch, "taskMode") ? patch.taskMode : patch.mode);
                if (!["t2v", "i2v", "fl2v", "l2v", "ref2va"].includes(mode)) throw new Error(`H3 Clip 模式无效：${mode}`);
                // taskMode is the execution contract. Keep the legacy alias in lockstep
                // so older readers cannot resurrect a different prompt format.
                patch.taskMode = mode;
                patch.mode = mode;
                operation.patch = patch;
            }
            // 六段完整性闸（堵直写摘要覆盖正式段）：仅当调用方显式开启（db.ts 非编译应用路径）、
            // patch.prompt 为非空字符串，且该段已有六段式正文或本段是正式制作 Clip（有 productionClipProjection）
            // 或 patch 标 promptCustom 时启用；草稿自由文本段（无投影、旧正文非六段、未标 promptCustom）不受影响。
            // 抛错使调用方整批 ops 事务回滚、不落库；committedReplay 只重建已提交状态，不在此复检。
            if (options.sixSectionGate && !options.committedReplay
                && typeof patch.prompt === "string" && patch.prompt.trim()) {
                const existing = segments[index];
                const hasProjection = Boolean(recordOf(existing.productionClipProjection).targetId);
                const gateEnabled = isH3SixSectionPromptText(existing.prompt) || hasProjection || patch.promptCustom === true;
                if (gateEnabled) {
                    const sixSection = validateH3SixSectionPrompt(patch.prompt);
                    if (!sixSection.ok) {
                        throw promptIncompleteSixSectionError({
                            nodeId, segmentId, missing: sixSection.missing, placeholders: sixSection.placeholders,
                            message: `${sixSection.error}；节点 ${nodeId} 段 ${segmentId} 拒绝写入`,
                        });
                    }
                }
            }
            // CAS：expectedFields 用于防止旧任务回写覆盖新任务，不是快照字节比对。
            // 对可编辑数组字段按语义比较，避免 Backend 自身规范化/共享同步补字段造成永久冲突。
            // expectedFields 是提交时的一次性校验条件，会随 ops 落进 canvas_operation_batches；
            // 历史重放只重建已提交状态，再校验旧期望值会让无关节点的请求整批回滚。
            if (!options.committedReplay && operation.expectedFields && typeof operation.expectedFields === "object") {
                for (const [field, expectedRaw] of Object.entries(operation.expectedFields as Record<string, unknown>)) {
                    // 跨进程缺失哨兵：Agent→Backend 经 JSON 传输时 undefined 键会被整体剥离，
                    // 发送端改用已定义的 null 表达「读取时该字段缺失」；对复合 CAS 字段在此还原为
                    // undefined 再比较，当前值仍缺失判一致、已被并发写入判冲突。进程内直传 undefined 不受影响。
                    const expected = expectedRaw === null && ["referenceBindings", "h3CharacterGroups"].includes(field) ? undefined : expectedRaw;
                    const current = segments[index][field];
                    if (!sameExpectedFieldValue(field, current, expected)) {
                        throw Object.assign(
                            new Error(`update_h3_segment CAS 失败：${nodeId}/${segmentId}.${field} 已不是期望值（当前 ${describeExpectedField(field, current)}，期望 ${describeExpectedField(field, expected)}）`),
                            { code: "STALE_EXPECTED_FIELD", currentValue: current, field, nodeId, segmentId },
                        );
                    }
                }
            }
            // id 不可改；其他字段 Object.assign 直接覆盖（patch 已是字段级差异，不传相同值进来）
            delete (patch as Record<string, unknown>).id;
            const nextSegment: Record<string, unknown> = { ...segments[index], ...patch };
            if (Array.isArray(operation.patchDelete)) {
                for (const key of (operation.patchDelete as unknown[]).map(String)) delete nextSegment[key];
            }
            if (trackReferenceEdits) {
                const changes = reconcileClientReferenceEdit(project, segments[index], nextSegment);
                if (Object.keys(changes).length) {
                    Object.assign(nextSegment, changes);
                    operation.patch = { ...patch, ...changes };
                }
            }
            segments[index] = nextSegment;
            const metadata = recordOf(node.metadata);
            metadata.segments = segments;
            node.metadata = metadata;
            result.updatedSegmentIds = [segmentId];
        } else if (operation.type === "add_h3_segment") {
            const nodeId = String(operation.nodeId || "");
            const incoming = recordOf(operation.segment);
            if (!nodeId) throw new Error("add_h3_segment 缺少 nodeId");
            if (!incoming.id) throw new Error("add_h3_segment.segment.id 必填");
            const node = lookup.node(nodeId);
            if (!node) throw new Error(`找不到节点：${nodeId}`);
            if (!isH3CanvasNode(node)) throw new Error(`节点 ${nodeId} 不是 H3 节点，不能使用 add_h3_segment`);
            const segments = segmentsOf(node);
            if (findSegmentIndex(segments, String(incoming.id)) >= 0) {
                throw new Error(`segment id ${String(incoming.id)} 已存在`);
            }
            const beforeSegmentId = String(operation.beforeSegmentId || "").trim();
            const afterSegmentId = String(operation.afterSegmentId || "").trim();
            if (beforeSegmentId && afterSegmentId) {
                throw new Error("add_h3_segment 不能同时指定 beforeSegmentId 和 afterSegmentId");
            }
            let insertIndex = segments.length;
            if (beforeSegmentId) {
                insertIndex = findSegmentIndex(segments, beforeSegmentId);
                if (insertIndex < 0) throw new Error(`beforeSegmentId 不存在：${beforeSegmentId}`);
            } else if (afterSegmentId) {
                const afterIndex = findSegmentIndex(segments, afterSegmentId);
                if (afterIndex < 0) throw new Error(`afterSegmentId 不存在：${afterSegmentId}`);
                insertIndex = afterIndex + 1;
            }
            // A newly inserted Clip has no authored outgoing continuity decision yet.
            // Preserve explicit choices; do not inherit a legacy node-wide chain switch.
            const firstShotId = Array.isArray(incoming.storyboardShots) ? String((incoming.storyboardShots[0] as Record<string, unknown> | undefined)?.referenceBindingId || "") : "";
            const firstFrameRef = (Array.isArray(incoming.referenceBindings) ? incoming.referenceBindings as Array<Record<string, unknown>> : [])
                .find(reference => String(reference.bindingId || reference.id || "") === firstShotId);
            const imageRefs = (Array.isArray(incoming.referenceBindings) ? incoming.referenceBindings as Array<Record<string, unknown>> : [])
                .filter(reference => reference.enabled !== false && !["video", "audio"].includes(String(reference.mediaType || "image")));
            const mode = String(incoming.taskMode || incoming.mode || "").toLowerCase();
            const explicitFirstFrame = firstFrameRef?.enabled !== false && !["video", "audio"].includes(String(firstFrameRef?.mediaType || "image")) && firstFrameRef?.role === "storyboard"
                || ["i2v", "i2va", "fl2v", "fl2va"].includes(mode) && imageRefs.length > 0;
            segments.splice(insertIndex, 0, { motionContextEnabled: false, tailFrameContinuation: !explicitFirstFrame && incoming.motionContextEnabled !== true, ...incoming });
            const metadata = recordOf(node.metadata);
            metadata.segments = segments;
            node.metadata = metadata;
            result.createdSegmentIds = [String(incoming.id)];
            result.insertedSegmentIndex = insertIndex;
        } else if (operation.type === "replace_h3_segments") {
            // 完全替换 segments（plan 重排等场景）。显式 op 走细粒度通道，绕过 update_node.metadata.segments 的「同 id 集合」严格校验。
            const nodeId = String(operation.nodeId || "");
            const incoming = Array.isArray(operation.segments) ? operation.segments as Array<Record<string, unknown>> : [];
            if (!nodeId) throw new Error("replace_h3_segments 缺少 nodeId");
            const node = lookup.node(nodeId);
            if (!node) throw new Error(`找不到节点：${nodeId}`);
            if (!isH3CanvasNode(node)) throw new Error(`节点 ${nodeId} 不是 H3 节点，不能使用 replace_h3_segments`);
            const seen = new Set<string>();
            for (const segment of incoming) {
                if (!segment.id) throw new Error("replace_h3_segments.segments[].id 必填");
                const id = String(segment.id);
                if (seen.has(id)) throw new Error(`replace_h3_segments.segments 包含重复 id: ${id}`);
                seen.add(id);
            }
            const previousSegments = segmentsOf(node);
            const previousIds = previousSegments.map((segment) => String(segment.id || ""));
            const incomingIds = incoming.map((segment) => String(segment.id || ""));
            result.deletedSegmentIds = previousIds.filter((id) => !incomingIds.includes(id));
            result.createdSegmentIds = incomingIds.filter((id) => !previousIds.includes(id));
            const metadata = recordOf(node.metadata);
            const previousById = new Map(previousSegments.map((segment) => [String(segment.id || ""), segment]));
            // replace_h3_segments 替换段数组的顺序和成员；同 ID 段按字段合并，省略字段继承旧值，
            // 只有调用方明确传入字段（例如 []）时才覆盖旧值。
            const merged = incoming.map((segment) => ({ ...(previousById.get(String(segment.id || "")) || {}), ...segment }));
            if (trackReferenceEdits) {
                const edits = reconcileClientReferenceRows(project, previousById, merged);
                if (edits.size) {
                    // Persist only the requested fields plus the derived authoring patch.
                    // Other fields continue to inherit from the same ID on history replay.
                    operation.segments = incoming.map(segment => ({ ...segment, ...edits.get(String(segment.id)) }));
                    for (const segment of merged) Object.assign(segment, edits.get(String(segment.id)));
                }
            }
            // 段输入锁：replace_h3_segments 虽按 id 合并、省略字段继承旧值，但显式投影字段
            // 仍会覆盖锁定段；在参考行 reconcile 之后统一用旧输入兜底，并延续锁/归档控制位。
            if (!options.committedReplay) {
                const removed=previousSegments.find(s=>s.archived===true&&!incomingIds.includes(String(s.id)));
                if(removed)throw archivedSegmentError(removed.id);
            }
            protectLockedSegmentsInReplacement(previousSegments, merged, !options.committedReplay);
            if(!options.committedReplay&&previousSegments.some(s=>s.archived===true))operation.segments=merged;
            metadata.segments = merged;
            node.metadata = metadata;
        } else if (operation.type === "delete_h3_segment") {
            const nodeId = String(operation.nodeId || "");
            const segmentId = String(operation.segmentId || "");
            if (!nodeId) throw new Error("delete_h3_segment 缺少 nodeId");
            if (!segmentId) throw new Error("delete_h3_segment 缺少 segmentId");
            const node = lookup.node(nodeId);
            if (!node) throw new Error(`找不到节点：${nodeId}`);
            if (!isH3CanvasNode(node)) throw new Error(`节点 ${nodeId} 不是 H3 节点，不能使用 delete_h3_segment`);
            const segments = segmentsOf(node);
            const index = findSegmentIndex(segments, segmentId);
            if (index < 0) {
                result.skipped = true;
            } else {
                if(!options.committedReplay&&segments[index].archived===true)throw archivedSegmentError(segmentId);
                segments.splice(index, 1);
                const metadata = recordOf(node.metadata);
                metadata.segments = segments;
                node.metadata = metadata;
                result.deletedSegmentIds = [segmentId];
            }
        } else if (operation.type === "move_h3_segment") {
            const nodeId = String(operation.nodeId || "");
            const segmentId = String(operation.segmentId || "");
            const beforeSegmentId = String(operation.beforeSegmentId || "").trim();
            const afterSegmentId = String(operation.afterSegmentId || "").trim();
            if (!nodeId) throw new Error("move_h3_segment 缺少 nodeId");
            if (!segmentId) throw new Error("move_h3_segment 缺少 segmentId");
            if (beforeSegmentId && afterSegmentId) throw new Error("move_h3_segment 不能同时指定 beforeSegmentId 和 afterSegmentId");
            if (segmentId === beforeSegmentId || segmentId === afterSegmentId) throw new Error("不能将 Clip 移动到自身相邻位置");
            const node = lookup.node(nodeId);
            if (!node) throw new Error(`找不到节点：${nodeId}`);
            if (!isH3CanvasNode(node)) throw new Error(`节点 ${nodeId} 不是 H3 节点，不能使用 move_h3_segment`);
            const segments = segmentsOf(node);
            const fromIndex = findSegmentIndex(segments, segmentId);
            if (fromIndex < 0) throw new Error(`节点 ${nodeId} 上找不到 segment ${segmentId}`);
            if(!options.committedReplay&&segments[fromIndex].archived===true)throw archivedSegmentError(segmentId);
            const [segment] = segments.splice(fromIndex, 1);
            let toIndex = segments.length;
            if (beforeSegmentId) {
                toIndex = findSegmentIndex(segments, beforeSegmentId);
                if (toIndex < 0) throw new Error(`beforeSegmentId 不存在：${beforeSegmentId}`);
            } else if (afterSegmentId) {
                const afterIndex = findSegmentIndex(segments, afterSegmentId);
                if (afterIndex < 0) throw new Error(`afterSegmentId 不存在：${afterSegmentId}`);
                toIndex = afterIndex + 1;
            }
            if (toIndex === fromIndex) {
                result.skipped = true;
            } else {
                segments.splice(toIndex, 0, segment);
                const metadata = recordOf(node.metadata);
                metadata.segments = segments;
                node.metadata = metadata;
                result.updatedSegmentIds = [segmentId];
                result.insertedSegmentIndex = toIndex;
            }
        } else if (operation.type === "delete_node") {
            const ids = new Set(Array.isArray(operation.ids) ? operation.ids.map(String) : [String(operation.id || "")]);
            if (!ids.size || ids.has("")) throw new Error("delete_node 需要提供 id 或 ids");
            const protectedNode=!options.committedReplay&&nodes.find(n=>ids.has(String(n.id))&&isH3CanvasNode(n)&&segmentsOf(n).some(s=>s.archived===true));
            if(protectedNode)throw archivedSegmentError(protectedNode.id);
            const deletedNodeIds = nodes.filter((node) => ids.has(String(node.id))).map((node) => String(node.id));
            for (let index = nodes.length - 1; index >= 0; index--) if (ids.has(String(nodes[index].id))) nodes.splice(index, 1);
            for (let index = connections.length - 1; index >= 0; index--) {
                if (ids.has(String(connections[index].fromNodeId)) || ids.has(String(connections[index].toNodeId))) connections.splice(index, 1);
            }
            lookup.resetNodes();
            lookup.resetConnections();
            result.deletedNodeIds = deletedNodeIds;
            if (!deletedNodeIds.length) result.skipped = true;
        } else if (operation.type === "delete_connections") {
            const ids = new Set(Array.isArray(operation.ids) ? operation.ids.map(String) : operation.id ? [String(operation.id)] : []);
            if (!operation.all && !ids.size) throw new Error("delete_connections 需要提供 id、ids 或 all=true");
            const deleted = operation.all
                ? connections.splice(0, connections.length)
                : connections.filter((connection) => ids.has(String(connection.id)));
            if (!operation.all) for (let index = connections.length - 1; index >= 0; index--) if (ids.has(String(connections[index].id))) connections.splice(index, 1);
            if (deleted.length) lookup.resetConnections();
            result.deletedConnectionIds = deleted.map((connection) => String(connection.id));
            result.deletedCount = result.deletedConnectionIds.length;
            if (!result.deletedCount) result.skipped = true;
        } else if (operation.type === "connect_nodes") {
            const fromNodeId = String(operation.fromNodeId || "");
            const toNodeId = String(operation.toNodeId || "");
            if (!lookup.node(fromNodeId)) throw new Error(`找不到连线起点：${fromNodeId}`);
            if (!lookup.node(toNodeId)) throw new Error(`找不到连线终点：${toNodeId}`);
            const role = operation.role ? String(operation.role) : "";
            if (!lookup.claimConnection(fromNodeId, toNodeId, role)) {
                result.skipped = true;
            } else {
                const id = String(operation.id || `connection-${crypto.randomUUID()}`);
                operation.id = id;
                connections.push({ id, fromNodeId, toNodeId, ...(role ? { role } : {}), ...(operation.order !== undefined ? { order: Number(operation.order) } : {}) });
                result.createdConnectionIds = [id];
            }
        } else if (operation.type === "select_nodes") {
            const ids = Array.isArray(operation.ids) ? operation.ids.map(String) : [];
            const missingNodeIds = lookup.missingNodes(ids);
            if (missingNodeIds.length) throw new Error(`找不到节点：${missingNodeIds.join(",")}`);
            project.selectedNodeIds = ids;
        } else if (operation.type === "run_generation") {
            const id = String(operation.nodeId || "");
            if (!lookup.node(id)) throw new Error(`找不到生成节点：${id}`);
        } else if (operation.type === "upsert_reference_asset") {
            const asset = recordOf(operation.asset);
            const id = String(asset.id || "");
            if (!id) throw new Error("upsert_reference_asset.asset.id 必填");
            const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog as Array<Record<string, unknown>> : [];
            const index = catalog.findIndex((item) => String(item.id || "") === id);
            const next = { ...(index >= 0 ? catalog[index] : {}), ...asset, id };
            if (index >= 0) catalog[index] = next;
            else catalog.push(next);
            project.referenceCatalog = catalog;
        } else if (operation.type === "delete_reference_asset") {
            const id = String(operation.assetId || "");
            if (!id) throw new Error("delete_reference_asset.assetId 必填");
            const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog as Array<Record<string, unknown>> : [];
            const index = catalog.findIndex((item) => String(item.id || "") === id);
            if (index < 0) result.skipped = true;
            else catalog.splice(index, 1);
            project.referenceCatalog = catalog;
        } else if (operation.type === "update_project") {
            const patch = recordOf(operation.patch);
            const allowed = ["title", "chatSessions", "activeChatId", "backgroundMode", "showImageInfo", "globalPrompt"];
            for (const key of allowed) if (key in patch) project[key] = patch[key];
        } else {
            throw new Error(`未知画布操作：${operation.type}`);
        }
        const timelineNode = lookup.node(String(operation.nodeId || operation.id || ""));
        if (isH3CanvasNode(timelineNode) && Array.isArray(recordOf(timelineNode!.metadata).segments)) {
            const metadata = recordOf(timelineNode!.metadata);
            metadata.segments = compactH3SegmentStarts(segmentsOf(timelineNode!), metadata.duration);
            timelineNode!.metadata = metadata;
        }
        results.push(result);
        results.push(...derived.map((operation) => ({ type: operation.type, ok: true })));
    }

    // 绑定是用户意图；仅在素材第一次进入项目时登记媒体，不把 Clip 职责反写到共享资产。
    const referenceNodes = new Set<string>();
    for (const operation of operations) {
        if (operation.type === "update_h3_segment" && Object.hasOwn(recordOf(operation.patch), "referenceBindings")) referenceNodes.add(String(operation.nodeId || ""));
        if (["add_h3_segment", "replace_h3_segments"].includes(operation.type)) referenceNodes.add(String(operation.nodeId || ""));
        if (operation.type === "add_node") referenceNodes.add(String(operation.id || ""));
        if (operation.type === "update_node" && Object.hasOwn(recordOf(operation.metadata), "segments")) referenceNodes.add(String(operation.id || ""));
    }
    for (const nodeId of referenceNodes) {
        const node = lookup.node(nodeId);
        if (isH3CanvasNode(node)) {
            canonicalizeH3References(node!, undefined, previousH3Segments.get(nodeId), options.committedReplay === true);
            registerH3ReferenceAssets(project, node!);
        }
    }
    project.nodes = nodes;
    project.connections = connections;
    return results;
}

// A short batch costs less to scan than to index. Count probes rather than
// operations: a single select_nodes can reference every node on the canvas.
const LINEAR_PROBES = 8;

class BatchLookup {
    private nodeProbes = 0;
    private edgeProbes = 0;
    private byId?: Map<string, Record<string, unknown>>;
    private edges?: Set<string>;

    constructor(
        private readonly nodes: Array<Record<string, unknown>>,
        private readonly connections: Array<Record<string, unknown>>,
    ) {}

    private nodeIndex() {
        if (!this.byId) {
            this.byId = new Map();
            // Match Array.find on legacy snapshots with duplicate IDs.
            for (let i = this.nodes.length - 1; i >= 0; i--) {
                const node = this.nodes[i];
                this.byId.set(String(node.id), node);
            }
        }
        return this.byId;
    }

    node(id: string) {
        if (!this.byId && ++this.nodeProbes <= LINEAR_PROBES) return this.nodes.find(node => String(node.id) === id);
        return this.nodeIndex().get(id);
    }

    missingNodes(ids: string[]) {
        if (ids.length <= LINEAR_PROBES) return ids.filter(id => !this.node(id));
        // A selection in canvas order (including a non-contiguous subset)
        // can be checked in one pass with no map. If the order differs, or
        // IDs repeat, index the entire graph before reporting missing IDs.
        if (!this.byId) {
            let next = 0;
            for (const node of this.nodes) {
                if (String(node.id) === ids[next] && ++next === ids.length) return [];
            }
        }
        const index = this.nodeIndex();
        return ids.filter(id => !index.has(id));
    }

    addNode(id: string, node: Record<string, unknown>) {
        this.byId?.set(id, node); // the caller already verified uniqueness
    }

    resetNodes() {
        this.byId = undefined;
        this.nodeProbes = 0;
    }

    // Claim the identity before appending to the ordered connection array.
    // Keep order and generated IDs out of the duplicate key, as on the wire.
    claimConnection(from: string, to: string, role: string) {
        if (!this.edges) {
            if (++this.edgeProbes <= LINEAR_PROBES) return !this.connections.some(edge =>
                String(edge.fromNodeId) === from && String(edge.toNodeId) === to && String(edge.role || "") === role);
            this.edges = new Set();
            for (const edge of this.connections) {
                this.edges.add(JSON.stringify([String(edge.fromNodeId), String(edge.toNodeId), String(edge.role || "")]));
            }
        }
        // No delimiter assumptions: IDs and roles can contain punctuation.
        const before = this.edges.size;
        this.edges.add(JSON.stringify([from, to, role]));
        return this.edges.size !== before;
    }

    resetConnections() {
        this.edges = undefined;
        this.edgeProbes = 0;
    }
}

function legacyMirrorsBindings(refs: Array<Record<string, unknown>>, bindings: Array<Record<string, unknown>>) {
    if (refs.length !== bindings.length) return false;
    const remaining = [...bindings];
    for (const ref of refs) {
        const refId = String(ref.bindingId || "");
        const refMedia = [ref.storageKey, ref.url].filter(Boolean).map(String);
        const match = remaining.findIndex((binding) => {
            if (refId && refId !== String(binding.id || "")) return false;
            const bindingMedia = [binding.storageKey, binding.url].filter(Boolean).map(String);
            return refMedia.some((media) => bindingMedia.includes(media)) || Boolean(refId && !refMedia.length && !bindingMedia.length);
        });
        if (match < 0) return false;
        remaining.splice(match, 1);
    }
    return true;
}

export function canonicalizeH3References(node: Record<string, unknown>, archiveLegacy?: (segment: Record<string, unknown>, index: number) => void, previousSegments?: Map<string, Record<string, unknown>>, committedReplay = false) {
    const metadata = recordOf(node.metadata);
    const segments = segmentsOf(node);
    for (const [index, segment] of segments.entries()) {
        const buckets = recordOf(segment.refs);
        const legacyRefs = Array.isArray(segment.refItems) && segment.refItems.length
            ? segment.refItems.map(recordOf)
            : ["image", "video", "audio"].flatMap((type) => Array.isArray(buckets[type]) ? (buckets[type] as unknown[]).map(recordOf) : buckets[type] ? [recordOf(buckets[type])] : []);
        const hasBindings = Array.isArray(segment.referenceBindings);
        const currentBindings = hasBindings ? segment.referenceBindings as Array<Record<string, unknown>> : [];
        const previous = previousSegments?.get(String(segment.id || ""));
        if (legacyRefs.length) archiveLegacy?.(segment, index);
        if (hasBindings && legacyRefs.length && !archiveLegacy && !committedReplay && (currentBindings.length || previous)) {
            const previousBindings = Array.isArray(previous?.referenceBindings) ? previous.referenceBindings.map(recordOf) : [];
            const previousBuckets = recordOf(previous?.refs);
            const previousHadLegacy = Boolean((Array.isArray(previous?.refItems) && previous.refItems.length)
                || ["image", "video", "audio"].some((type) => Array.isArray(previousBuckets[type]) ? previousBuckets[type].length : previousBuckets[type]));
            const bucketRefs = ["image", "video", "audio"].flatMap((type) => Array.isArray(buckets[type]) ? (buckets[type] as unknown[]).map(recordOf) : buckets[type] ? [recordOf(buckets[type])] : []);
            const mirrorsPrevious = previous && !previousHadLegacy && previousBindings.length > 0
                && legacyMirrorsBindings(legacyRefs, previousBindings)
                && (!bucketRefs.length || legacyMirrorsBindings(bucketRefs, previousBindings));
            const mirrorsCurrent = currentBindings.length > 0 && legacyMirrorsBindings(legacyRefs, currentBindings)
                && (!bucketRefs.length || legacyMirrorsBindings(bucketRefs, currentBindings));
            const unchangedExisting = previousHadLegacy && JSON.stringify(previousBindings) === JSON.stringify(currentBindings)
                && currentBindings.length === legacyRefs.length
                && legacyRefs.every((ref) => !ref.bindingId || currentBindings.some((binding) => String(binding.id || "") === String(ref.bindingId)));
            // 旧字段是绑定的历史镜像，不是一次独立意图。只有在「上一版本来就是干净的绑定」
            // 时，本批夹带的旧字段才必然是过期残留（关掉服装/声线后前端仍会重发它）：
            // 此时按当前绑定放行。上一版仍带旧字段说明真在迁移或扩充，继续按原有规则校验。
            //
            // 可放行的旧字段可以引用「上一版或当前版绑定里存在过」的 binding：用户在 UI 关闭
            // 服装/声线后，前端内存里的旧字段仍夹带着刚被移除的那条 bindingId，而它的真值
            // （当前绑定）已经完整表达了用户意图。只有旧字段引用了两版绑定都没有的 binding，
            // 才可能丢掉唯一一份原数据，那种情况仍然拒绝。
            const knownBindingIds = new Set([
                ...previousBindings.map((binding) => String(binding.id || "")),
                ...currentBindings.map((binding) => String(binding.id || "")),
            ]);
            const mirrorsKnownBinding = (ref: Record<string, unknown>) => !ref.bindingId || knownBindingIds.has(String(ref.bindingId));
            const legacyIsStaleSubset = !previousHadLegacy
                && legacyRefs.every(mirrorsKnownBinding)
                && bucketRefs.every(mirrorsKnownBinding);
            if (!mirrorsPrevious && !mirrorsCurrent && !unchangedExisting && !legacyIsStaleSubset) {
                throw new Error(`H3 Clip ${String(segment.id || "")} 的绑定与旧参考不一致，拒绝丢弃原数据`);
            }
        }
        if (!hasBindings || !currentBindings.length && (archiveLegacy || !previous || committedReplay)) {
            const legacy = { ...segment };
            delete legacy.referenceBindings;
            const converted = referenceBindingsOf(legacy).bindings;
            if (legacyRefs.length && converted.length !== legacyRefs.length) throw new Error(`H3 Clip ${String(segment.id || "")} 的旧参考无法完整迁移，原数据已保留`);
            if (converted.length) segment.referenceBindings = converted;
        }
        delete segment.refItems;
        delete segment.refs;
    }
    metadata.segments = segments;
    metadata.h3DataVersion = 2;
    node.metadata = metadata;
}

export function registerH3ReferenceAssets(project: Record<string, unknown>, node: Record<string, unknown>) {
    const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog as Array<Record<string, unknown>> : [];
    const byId = new Map(catalog.map((asset) => [String(asset.id || ""), asset]));
    const conflicts = (asset: Record<string, unknown>, binding: Record<string, unknown>) => {
        const assetSource = String(asset.sourceNodeId || "");
        const bindingSource = String(binding.sourceNodeId || "");
        if (assetSource && !bindingSource) return false; // 旧绑定可只有媒体快照；项目资产仍保有动态来源。
        if (assetSource && bindingSource) return assetSource !== bindingSource;
        const assetMedia = String(asset.storageKey || asset.url || "");
        const bindingMedia = String(binding.storageKey || binding.url || "");
        return Boolean(assetMedia && bindingMedia && assetMedia !== bindingMedia);
    };
    const segments = segmentsOf(node);
    let changed = false;
    for (const segment of segments) {
        const bindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, unknown>> : [];
        for (const binding of bindings) {
            const originalId = String(binding.assetId || "");
            if (!originalId) continue;
            const identity = String(binding.sourceNodeId ? `node:${binding.sourceNodeId}` : binding.storageKey || binding.url || "");
            let id = originalId;
            const existing = byId.get(id);
            if (existing && conflicts(existing, binding)) {
                id = `${originalId}-${crypto.createHash("sha256").update(identity).digest("hex").slice(0, 10)}`;
                binding.assetId = id;
                changed = true;
            }
            const resolved = byId.get(id);
            if (resolved) {
                if (conflicts(resolved, binding)) throw new Error(`参考资产 ID 冲突：${id}`);
                // 同一 assetId 换了首帧素材（例如把首帧换成洗过的图）时，目录条目必须一起换。
                // 之前只补空字段，于是 storageKey 永远停在旧图：执行按 binding 跑新图，
                // 设置面板与缩略图却按目录显示老图，两边各说各话。
                const refreshed = ["storageKey", "url", "mimeType"].filter(
                    (field) => binding[field] && String(binding[field]) !== String(resolved[field] || ""),
                );
                for (const field of refreshed) { resolved[field] = binding[field]; changed = true; }
                for (const field of ["storageKey", "url", "mimeType", "sourceNodeId", "mediaType"]) {
                    if (!resolved[field] && binding[field]) { resolved[field] = binding[field]; changed = true; }
                }
                continue;
            }
            const asset = {
                id,
                label: String(binding.label || id),
                mediaType: String(binding.mediaType || "image"),
                role: "other",
                tags: [],
                ...(binding.url ? { url: binding.url } : {}),
                ...(binding.storageKey ? { storageKey: binding.storageKey } : {}),
                ...(binding.mimeType ? { mimeType: binding.mimeType } : {}),
                ...(binding.sourceNodeId ? { sourceNodeId: binding.sourceNodeId } : {}),
            };
            catalog.push(asset);
            byId.set(id, asset);
            changed = true;
        }
    }
    if (changed) {
        project.referenceCatalog = catalog;
        recordOf(node.metadata).segments = segments;
    }
}

function nodesOf(project: Record<string, unknown>) {
    if (!Array.isArray(project.nodes)) project.nodes = [];
    return project.nodes as Array<Record<string, unknown>>;
}

function smartImagePrimary(node: Record<string, unknown>) {
    const metadata = recordOf(node.metadata);
    if (node.type !== "config" || metadata.smart !== true || (metadata.generationMode || "image") !== "image") return null;
    const images = Array.isArray(metadata.images) ? metadata.images as Array<Record<string, unknown>> : [];
    const primaryId = String(metadata.primaryImageId || "");
    const image = images.find((item) => String(item.id || "") === primaryId) || images[0];
    if (!image || (!image.content && !image.url && !image.storageKey)) return null;
    return { id: String(image.id || ""), image };
}

function linkedCharacterPrimaryUpdate(previous: Record<string, unknown>, current: Record<string, unknown>, nodes: Array<Record<string, unknown>>) {
    const before = smartImagePrimary(previous);
    const after = smartImagePrimary(current);
    if (!before || !after || !after.id || before.id === after.id) return [] as CanvasOperation[];
    const media = after.image;
    return nodes.flatMap((node): CanvasOperation[] => {
        const metadata = recordOf(node.metadata);
        if (node.type !== "character" || !Array.isArray(metadata.characterImages)) return [];
        const images = metadata.characterImages as Array<Record<string, unknown>>;
        const index = images.findIndex((image) => String(image.sourceNodeId || "") === String(current.id || ""));
        if (index < 0) return [];
        const url = media.content || media.url || "";
        const storageKey = media.storageKey || "";
        const characterImages = images.map((image) => String(image.sourceNodeId || "") === String(current.id || "")
            ? { ...image, url, storageKey, width: media.naturalWidth || media.width || image.width,
                height: media.naturalHeight || media.height || image.height, bytes: media.bytes || 0, mimeType: media.mimeType || "image/png" }
            : image);
        const primary = characterImages[index];
        return [{ type: "update_node", id: String(node.id), metadata: { characterImages, characterPrimaryIndex: index, content: url, storageKey,
            naturalWidth: primary.width, naturalHeight: primary.height, bytes: primary.bytes, mimeType: primary.mimeType } }];
    });
}

function connectionsOf(project: Record<string, unknown>) {
    if (!Array.isArray(project.connections)) project.connections = [];
    return project.connections as Array<Record<string, unknown>>;
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 同一绑定在一段 Clip 里只能占一个 Picture 槽位。
 *
 * 环境（scene）绑定会被多条写路径重复追加：编译投影、兄弟片段继承、故事板同步各写一次，
 * 于是数组里出现两行同一 id 的绑定。节点按数组顺序编号 <Picture N>，而编译产物按真实条目编号，
 * 两边从第二张起就错开一位——提示词里的 <Picture 2> 实际指向环境图，甚至越界报缺图。
 * 所有写入 update_h3_segment 的 referenceBindings 都在这里按 id 去重（无 id 时按来源+资源键）。
 */
function dedupeH3ReferenceBindings(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    const seen = new Set<string>();
    const unique: unknown[] = [];
    for (const item of value) {
        const row = recordOf(item);
        const id = String(row.id || row.bindingId || "");
        const key = id
            ? `id:${id}`
            : ["node", row.sourceNodeId || row.nodeId, row.storageKey, row.assetId, row.role, row.usage, row.label]
                .map(field => String(field || "")).join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(item);
    }
    return unique;
}

function orderedGroupForMember(nodes: Array<Record<string, unknown>>, member: Record<string, unknown>) {
    const groupId = String(recordOf(member.metadata).groupId || "");
    return nodes.find((node) => String(node.id) === groupId && recordOf(node.metadata).orderedGroup === true);
}

/** MCP/协作新增或转入节点时同步有序组槽位；已有槽位顺序和调用方明确给出的位置优先。 */
function syncOrderedGroupMembership(nodes: Array<Record<string, unknown>>, nodeId: string, previousGroupId?: string, preservePosition = false) {
    const member = nodes.find((node) => String(node.id) === nodeId);
    if (!member || String(member.type || "") === "group") return;
    const nextGroupId = String(recordOf(member.metadata).groupId || "");
    const groupIds = new Set([previousGroupId || "", nextGroupId].filter(Boolean));
    groupIds.forEach((groupId) => {
        const group = nodes.find((node) => String(node.id) === groupId && recordOf(node.metadata).orderedGroup === true);
        if (!group) return;
        const metadata = recordOf(group.metadata);
        const knownIds = new Set(nodes.filter((node) => String(node.id) !== String(group.id) && String(node.type || "") !== "group").map((node) => String(node.id)));
        const legacyMemberIds = nodes.filter((node) => String(recordOf(node.metadata).groupId || "") === groupId && knownIds.has(String(node.id))).map((node) => String(node.id));
        const rawSlots = Array.isArray(metadata.groupSlots) ? metadata.groupSlots.map(String) : [];
        const slots = rawSlots.length ? rawSlots.filter((id, index, all) => knownIds.has(id) && all.indexOf(id) === index) : legacyMemberIds;
        const nextSlots = nextGroupId === groupId ? (slots.includes(nodeId) ? slots : [...slots, nodeId]) : slots.filter((id) => id !== nodeId);
        // 明确的槽位顺序已随本批操作提交时，成员归属更新不能再重排整组并覆盖显式布局。
        if (rawSlots.length && nextSlots.length === rawSlots.length && nextSlots.every((id, index) => id === rawSlots[index])) return;
        metadata.groupSlots = nextSlots;
        group.metadata = metadata;
        if (!nextSlots.length) return;

        const columns = Math.max(1, Math.min(12, Math.round(Number(metadata.orderedGroupColumns)) || 4));
        const displayCount = nextSlots.length % columns === 0 ? nextSlots.length + columns : nextSlots.length + (columns - nextSlots.length % columns);
        const groupPosition = recordOf(group.position);
        const groupWidth = Number(group.width || 0);
        const groupHeight = Number(group.height || 0);
        const gap = 14;
        const padding = { left: 24, right: 24, top: 52, bottom: 24 };
        const rows = Math.ceil(Math.max(displayCount, 1) / columns);
        const availableWidth = Math.max(0, groupWidth - padding.left - padding.right);
        const availableHeight = Math.max(0, groupHeight - padding.top - padding.bottom);
        const gapX = columns > 1 ? Math.min(gap, Math.max(0, (availableWidth - columns) / (columns - 1))) : 0;
        const gapY = rows > 1 ? Math.min(gap, Math.max(0, (availableHeight - rows) / (rows - 1))) : 0;
        const cellWidth = Math.max(0, (availableWidth - gapX * (columns - 1)) / columns);
        const cellHeight = Math.max(0, (availableHeight - gapY * (rows - 1)) / rows);
        nextSlots.forEach((memberId, slotIndex) => {
            if (preservePosition && memberId === nodeId) return;
            const slotMember = nodes.find((node) => String(node.id) === memberId);
            if (!slotMember) return;
            const originalWidth = Number(slotMember.width || 0);
            const originalHeight = Number(slotMember.height || 0);
            const scale = Math.min(1, cellWidth / Math.max(originalWidth, 1), cellHeight / Math.max(originalHeight, 1));
            const width = originalWidth * scale;
            const height = originalHeight * scale;
            slotMember.position = {
                x: Number(groupPosition.x || 0) + padding.left + (slotIndex % columns) * (cellWidth + gapX) + (cellWidth - width) / 2,
                y: Number(groupPosition.y || 0) + padding.top + Math.floor(slotIndex / columns) * (cellHeight + gapY) + (cellHeight - height) / 2,
            };
            slotMember.width = width;
            slotMember.height = height;
        });
    });
}

function sameValue(left: unknown, right: unknown) {
    if (Object.is(left, right)) return true;
    if ((left && typeof left === "object") || (right && typeof right === "object")) {
        try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
    }
    return String(left ?? "") === String(right ?? "");
}

/**
 * expectedFields 的语义基线：只用于判断「这段值是否已被别处改写」，不是请求快照的字节校验。
 * 数组保持顺序语义（参考顺序有意义），但单项忽略对象键顺序与 undefined 字段，
 * 这样 Backend 规范化、资产目录登记、共享派生补的字段不会把一次正常写入永久判成冲突。
 */
function canonicalExpectedField(value: unknown): string {
    if (value === undefined) return "<missing>";
    const normalizeObject = (source: Record<string, unknown>) => {
        const normalized: Record<string, unknown> = {};
        for (const key of Object.keys(source).sort()) {
            const entry = source[key];
            if (entry !== undefined) normalized[key] = entry;
        }
        return JSON.stringify(normalized);
    };
    if (Array.isArray(value)) return value.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
            ? normalizeObject(item as Record<string, unknown>)
            : JSON.stringify(item) ?? String(item)).join("\u0000");
    if (value && typeof value === "object") return normalizeObject(value as Record<string, unknown>);
    return JSON.stringify(value) ?? String(value);
}

/**
 * referenceBindings 里的 url/storageKey/mimeType 是媒体快照字段，由 Backend/资产目录在
 * 结果归档后回填，不是客户端 authored 的语义字段（见 ReferenceBinding 注释）。CAS 基线只
 * 比较客户端可控的引用关系；否则 Backend 补的存储键会把一次正常写入永久判成冲突，表现为
 * 「不同节点无法同时编辑」——改 A 节点的文本被 B 节点的 referenceBindings 期望值整批回滚。
 */
function stripBindingMediaFields(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    return value.map((item) => {
        if (!item || typeof item !== "object") return item;
        const { url, storageKey, mimeType, ...rest } = item as Record<string, unknown>;
        return rest;
    });
}

function sameExpectedFieldValue(field: string, current: unknown, expected: unknown) {
    // 写入时 patch.referenceBindings 会强制去重，期望值必须按同一规则归一化。
    // 否则客户端/派生流程读到带重复项的快照后，「读自己的写」也会永远判成冲突，形成确定性死锁。
    // 媒体快照字段（url/storageKey/mimeType）由 Backend 回填，不参与 CAS 基线，避免无关节点写操作被整批回滚。
    const normalize = (value: unknown) => field === "referenceBindings" ? stripBindingMediaFields(dedupeH3ReferenceBindings(value)) : value;
    const left = normalize(current), right = normalize(expected);
    if (sameValue(left, right)) return true;
    if (!["referenceBindings", "h3CharacterGroups"].includes(field)) return false;
    return canonicalExpectedField(left) === canonicalExpectedField(right);
}

function describeExpectedField(field: string, value: unknown) {
    if (Array.isArray(value)) return `${value.length} 项[${value.map((item) => String(recordOf(item).id || "")).filter(Boolean).join(",")}]`;
    return JSON.stringify(value) ?? String(value);
}

/**
 * Raw canvas_apply_ops callers may omit position. Never put several such nodes
 * at (0,0): the operation list is applied sequentially, so a rightward slot
 * chosen from the current nodes also spaces nodes created in the same batch.
 */
function nextUntakenNodePosition(nodes: Array<Record<string, unknown>>) {
    const gap = 96;
    const validNodes = nodes.filter((node) => node.position && typeof node.position === "object");
    if (!validNodes.length) return { x: 0, y: 0 };
    const right = Math.max(...validNodes.map((node) => {
        const position = recordOf(node.position);
        return Number(position.x || 0) + Number(node.width || canvasNodeDefaultSize(node.type).width);
    }));
    return { x: right + gap, y: 0 };
}

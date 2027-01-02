import { withH3ParameterEdits } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { withFieldEntry } from "@basketikun/canvas-agent/drama/field-authority";
import { validateNodeUpdate, validateH3Edit, validateH3Metadata } from "@basketikun/canvas-agent/schemas";
import { CANVAS_ACTIVE_TASK_NODE_FIELDS, H3_LOCAL_VIEW_FIELDS, H3_RUNTIME_NODE_FIELDS, H3_RUNTIME_SEGMENT_FIELDS } from "@basketikun/canvas-agent/runtime-fields";
import { isH3CanvasNode, type CanvasOperation } from "./project-ops.js";
import { assertArchivedSegmentEdit } from "./segment-input-lock.js";
import { collaborationError, commandFingerprint } from "./collaboration.js";

const recordOf = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const reject = (field: string) => { throw collaborationError("RUNTIME_FIELD_OWNED", `字段 ${field} 由后台任务维护，请使用生成/取消等任务命令`); };

function withoutH3LocalViewFields(value: unknown) {
    const metadata = { ...recordOf(value) };
    for (const field of H3_LOCAL_VIEW_FIELDS) delete metadata[field];
    return metadata;
}

/** 新建/导入边界同样剥离个人视图，避免旧客户端把窗口状态写进共享项目种子。 */
export function stripCanvasLocalViewState<T extends Record<string, unknown>>(input: T, options?: { clone?: boolean }): T {
    // Fresh SQLite reads already own their graph. External create/import callers
    // keep the default detached-copy contract.
    const project = (options?.clone === false ? input : structuredClone(input)) as T & { nodes?: unknown[] };
    if (!Array.isArray(project.nodes)) return project;
    project.nodes = project.nodes.map((value) => {
        const node = recordOf(value);
        // Historical-alias status is a backend read projection, not imported or
        // client-authored metadata. The registry reattaches it on live reads.
        const metadata=recordOf(node.metadata);
        if (isH3CanvasNode(node)) { const next=withoutH3LocalViewFields(metadata); delete next.sharedAssetHistoricalAlias; return {...node,metadata:next}; }
        if (Object.hasOwn(metadata,"sharedAssetHistoricalAlias")) {
            const next={...metadata}; delete next.sharedAssetHistoricalAlias;
            return {...node,metadata:next};
        }
        return node;
    });
    return project as T;
}

function checkPatch(previous: Record<string, unknown>, patch: Record<string, unknown>, deleted: unknown, fields: readonly string[]) {
    for (const key of fields) {
        if (Array.isArray(deleted) && deleted.includes(key)) reject(key);
        if (Object.hasOwn(patch, key) && commandFingerprint([previous[key]]) !== commandFingerprint([patch[key]])) reject(key);
    }
}

function isProductionBoundNode(node: Record<string, unknown>) {
    const metadata = recordOf(node.metadata);
    return Boolean(metadata.productionSceneId) || (Array.isArray(metadata.segments) && metadata.segments.some(value => Boolean(recordOf(recordOf(value).productionClipProjection).targetId)));
}
function isSceneBoundH3Node(node: Record<string, unknown>) {
    return Boolean(recordOf(node.metadata).productionSceneId);
}
function isEmptySceneBoundH3Node(node: Record<string, unknown>, project: Record<string, unknown>) {
    const metadata = recordOf(node.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
    const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [];
    return Boolean(metadata.productionSceneId)
        && segments.length === 0
        && !metadata.content && !metadata.storageKey && !metadata.runtimeTaskId
        && !["queued", "loading", "generating", "awaiting_confirmation"].includes(String(metadata.status || ""))
        && !connections.some(connection => connection.fromNodeId === node.id || connection.toNodeId === node.id);
}
function assertProductionSegmentMembership(previousMetadata: Record<string, unknown>, incoming: unknown) {
    if (!Array.isArray(incoming)) return;
    const previous = Array.isArray(previousMetadata.segments) ? previousMetadata.segments.map(recordOf) : [];
    // 制作稿真正拥有的段 = 带 productionClipProjection.targetId 的段。
    // 孤儿段（如重拆镜污染留下的「节拍N」）没有制作稿归属，画布可独立增删，不应被归属门禁拦住。
    const ownedIds = previous.filter(segment => Boolean(recordOf(segment.productionClipProjection).targetId)).map(segment => String(segment.id));
    if (!ownedIds.length && !previousMetadata.productionSceneId) return;
    const nextIds = incoming.map(recordOf).map(segment => String(segment.id || ""));
    const nextSet = new Set(nextIds);
    // 归属段必须全部保留且相对顺序不变；孤儿段可自由增删/重排。
    const ownedInNext = nextIds.filter(id => ownedIds.includes(id));
    if (ownedIds.some(id => !nextSet.has(id)) || ownedInNext.length !== ownedIds.length
        || ownedIds.some((id, index) => id !== ownedInNext[index])) {
        throw collaborationError("PRODUCTION_CLIP_MEMBERSHIP_OWNED", "制作绑定的 Clip 由制作台维护，不能从画布删除或重排；无制作稿归属的孤儿段可独立增删");
    }
}
function assertProductionStoryboardUnchanged(previous: Record<string, unknown>, incoming: Record<string, unknown>, deleted?: unknown) {
    if (!recordOf(previous.productionClipProjection).targetId) return;
    const removed = Array.isArray(deleted) ? deleted.map(String) : [];
    for (const field of ["storyboardShots", "storyboardDurations"]) {
        if (removed.includes(field) || Object.hasOwn(incoming, field) && commandFingerprint(incoming[field]) !== commandFingerprint(previous[field])) {
            throw collaborationError("PRODUCTION_SHOTBOARD_SOURCE_OWNED", `字段 ${field} 必须通过制作台 Shot 数据写入`);
        }
    }
    // B（产品决定）：画布可直接增删改本 Clip 的参考绑定（含分镜图角色），不再拦 referenceBindings。
    // 分镜 Shots / Durations 仍由生产台独占（见上方字段循环）；由此可能出现的孤儿空分镜卡风险已被接受。
}

/** 客户端携带的 source.kind 只是展示信息，不是写后台状态的权限。 */
export function prepareClientCanvasOperation(project: Record<string, unknown>, operation: CanvasOperation) {
    let patch = recordOf(operation.patch);
    if (operation.type === "delete_node") {
        const ids = new Set(Array.isArray(operation.ids) ? operation.ids.map(String) : [String(operation.id || "")]);
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        if (nodes.some(node => ids.has(String(node.id)) && isH3CanvasNode(node) && isSceneBoundH3Node(node) && !isEmptySceneBoundH3Node(node, project))) {
            throw collaborationError("PRODUCTION_SCENE_NODE_OWNED", "场次 H3 节点由制作台维护；请在制作台确认删除场次");
        }
    }
    if (operation.type === "update_node" && (Object.hasOwn(patch, "id") || Object.hasOwn(patch, "metadata"))) {
        throw collaborationError("INVALID_NODE_PATCH", "节点 ID 不可修改；metadata 必须使用独立的增量字段，不能放在 patch 中整体覆盖");
    }
    if (operation.type === "update_node") {
        const previous = (project.nodes as any[] || []).find(node => node.id === operation.id);
        operation.patch = validateNodeUpdate(operation, previous); patch = recordOf(operation.patch);
    }
    if (operation.type === "add_node" && isH3CanvasNode({ type: operation.nodeType })) {
        operation.metadata = withoutH3LocalViewFields(operation.metadata);
    }
    const nodeId = operation.type === "update_node" ? operation.id : operation.nodeId;
    const node = (Array.isArray(project.nodes) ? project.nodes as Record<string, unknown>[] : []).find((node) => node.id === nodeId);
    if (operation.type === "update_node" && node && !isH3CanvasNode(node)) {
        const metadata = recordOf(node.metadata);
        // 普通媒体/文本生成（含浏览器脚本执行器）先由 Backend 绑定任务；绑定期间收口瞬态字段。
        // 旧窗口夹带这些字段时直接保留后台值，避免连同同批提示词/布局编辑一起拒绝。
        if (String(metadata.runtimeTaskId || "")) {
            const update = recordOf(operation.metadata);
            for (const field of CANVAS_ACTIVE_TASK_NODE_FIELDS) delete update[field];
            operation.metadata = update;
            if (Array.isArray(operation.metadataDelete)) operation.metadataDelete = operation.metadataDelete.filter((field) => !CANVAS_ACTIVE_TASK_NODE_FIELDS.includes(field as typeof CANVAS_ACTIVE_TASK_NODE_FIELDS[number]));
        }
    }
    if (operation.type === "update_node" && node) {
        const incoming = recordOf(operation.metadata), previous = recordOf(node.metadata);
        if (Object.hasOwn(incoming, "sharedPromotionOrigin") && commandFingerprint(incoming.sharedPromotionOrigin) !== commandFingerprint(previous.sharedPromotionOrigin) || Array.isArray(operation.metadataDelete) && operation.metadataDelete.includes("sharedPromotionOrigin")) throw collaborationError("SHARED_ORIGIN_OWNED", "存量共享接入来源由 Backend 登记，不能直接修改");
    }
    if (!isH3CanvasNode(node)) return;
    const metadata = recordOf(node!.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments as Record<string, unknown>[] : [];
    // 方案二：画布与制作台对等维护 Clip，制作稿不再是独占权威源。
    // 段的新增/删除/重排一律放行，结构变更由 canvas-production-sync 回写制作稿 draft，
    // 保证两边统一数据源；不再按 productionClipProjection.targetId 拦截画布的结构操作。
    const protectFormal = (previous: Record<string, unknown>, incoming: Record<string, unknown>, deleted?: unknown) => {
        if (Object.hasOwn(incoming, "productionClipProjection") && commandFingerprint(incoming.productionClipProjection) !== commandFingerprint(previous.productionClipProjection) || Array.isArray(deleted) && deleted.includes("productionClipProjection")) throw collaborationError("FORMAL_CLIP_OWNED", withFieldEntry("productionClipProjection", "制作投影摘要由 Backend 管理"));
        if (!previous.productionClipProjection) return;
        // 创作字段允许手动编辑；保留原编译摘要作为基线，重新投影时检测并保留人工修改。
        for (const field of ["directorEngine", "directorSourceHash"]) if (Array.isArray(deleted) && deleted.includes(field) || Object.hasOwn(incoming, field) && commandFingerprint(incoming[field]) !== commandFingerprint(previous[field])) throw collaborationError("FORMAL_CLIP_OWNED", withFieldEntry(field, `字段 ${field} 由 Backend 维护，不能直接修改编译身份`));
        // 正式 Clip 时长由制作稿 Shot 时长求和派生，不是可编辑配置（canvas-contracts.md:96）。
        // 只允许编译投影（runtimeWrite，不经过本函数）改写；画布手工 ops 改 duration 一律拒绝。
        if (Array.isArray(deleted) && deleted.includes("duration") || Object.hasOwn(incoming, "duration") && Number(incoming.duration) !== Number(previous.duration)) {
            throw collaborationError("FORMAL_CLIP_DURATION_OWNED", withFieldEntry("duration", "正式 Clip 时长由制作台分镜派生，请在制作台调整镜头时长"));
        }
    };
    const preserveSegments = (incoming: unknown) => {
        if (!Array.isArray(incoming)) return;
        for (const value of incoming) {
            const segment = recordOf(value);
            const previous = segments.find((item) => item.id === segment.id);
            if (!previous) continue; // 新实体/导入不是对已有任务状态的覆盖。
            assertArchivedSegmentEdit(previous,segment);
            // Line ownership belongs to the saved edit. Whole-row snapshots from older
            // clients cannot drop it (or claim somebody's hand-written line).
            if (Object.hasOwn(previous, "storyboardPromptCues")) segment.storyboardPromptCues = structuredClone(previous.storyboardPromptCues);
            else delete segment.storyboardPromptCues;
            assertProductionStoryboardUnchanged(previous, segment);
            const changed = Object.fromEntries(Object.entries(segment).filter(([key, value]) => commandFingerprint(value) !== commandFingerprint(previous[key])));
            Object.assign(segment, withH3ParameterEdits(previous, changed));
            protectFormal(previous, segment);
            if (previous.productionClipProjection) {
                segment.productionClipProjection = structuredClone(previous.productionClipProjection);
                for (const field of ["duration", "prompt", "referenceBindings", "directorEngine", "directorSourceHash", "h3CharacterGroups", "storyboardShots", "tailFrameContinuation", "motionContextEnabled", "audioReferenceMode", "autoVoiceGroupIds", "voiceReferenceNotes", "voiceOverrides"]) if (!Object.hasOwn(segment, field) && Object.hasOwn(previous, field)) segment[field] = structuredClone(previous[field]);
            }
            checkPatch(previous, segment, undefined, H3_RUNTIME_SEGMENT_FIELDS);
            // 重排/完整替换可以省略只读字段，必须按稳定 ID 从后台继承，不能丢掉结果。
            for (const key of H3_RUNTIME_SEGMENT_FIELDS) if (Object.hasOwn(previous, key)) segment[key] = structuredClone(previous[key]);
        }
    };
    if (operation.type === "update_node") {
        if (Object.hasOwn(patch, "type") && patch.type !== node!.type) reject("type（运行节点类型）");
        if (Array.isArray(operation.metadataDelete) && operation.metadataDelete.includes("segments")) {
            throw collaborationError("INVALID_NODE_PATCH", "删除 Clip 必须使用 delete_h3_segment 或 replace_h3_segments，不能删除整个 segments 字段");
        }
        const update = withoutH3LocalViewFields(operation.metadata);
        operation.metadata = update;
        if (isProductionBoundNode(node!)) {
            for (const field of ["productionSceneId", "productionOwnerKind", "productionOwnerId"]) {
                if (Array.isArray(operation.metadataDelete) && operation.metadataDelete.includes(field)
                    || Object.hasOwn(update, field) && commandFingerprint(update[field]) !== commandFingerprint(metadata[field])) {
                    throw collaborationError("PRODUCTION_SCENE_BINDING_OWNED", "制作场次绑定由制作台维护");
                }
            }
            // 方案二：段成员/顺序由画布与制作台共同维护，不再校验归属段不可增删重排。
        }
        if (Array.isArray(operation.metadataDelete)) operation.metadataDelete = operation.metadataDelete.filter((field) => !H3_LOCAL_VIEW_FIELDS.includes(field as typeof H3_LOCAL_VIEW_FIELDS[number]));
        checkPatch(metadata, update, operation.metadataDelete, H3_RUNTIME_NODE_FIELDS);
        preserveSegments(update.segments);
        validateH3Metadata(update);
    } else if (operation.type === "update_h3_segment") {
        if (Object.hasOwn(patch, "id") || (Array.isArray(operation.patchDelete) && operation.patchDelete.includes("id"))) throw collaborationError("INVALID_NODE_PATCH", "Clip ID 不可修改");
        const previous = segments.find((segment) => segment.id === operation.segmentId);
        if (previous) {
            if(patch.archived===true&&previous.archived!==true&&["queued","loading","awaiting_confirmation","running"].includes(String(previous.status)))throw collaborationError("CLIP_BUSY","请等待本段正在运行的任务结束再归档");
            assertArchivedSegmentEdit(previous,patch,operation.patchDelete);
            Object.assign(patch, withH3ParameterEdits(previous, patch));
            delete patch.storyboardPromptCues;
            if (Array.isArray(operation.patchDelete)) operation.patchDelete = operation.patchDelete.filter(key => key !== "storyboardPromptCues");
            assertProductionStoryboardUnchanged(previous, patch, operation.patchDelete);
            protectFormal(previous, patch, operation.patchDelete);
            checkPatch(previous, patch, operation.patchDelete, H3_RUNTIME_SEGMENT_FIELDS);
        }
        // 段级锁/归档属于协作控制状态，不是 H3 Clip 生成配置：HTTP 写入入口直接放行落库，
        // 不参与 clip 可编辑字段白名单（MCP 入口的同名白名单在 canvas-agent edit-validation 内单独维护）。
        const SEGMENT_CONTROL_KEYS = ["inputLocked", "inputLockedAt", "archived", "archivedAt"];
        validateH3Edit(Object.fromEntries(Object.entries(patch).filter(([key]) => !H3_RUNTIME_SEGMENT_FIELDS.includes(key as any) && key !== "productionClipProjection" && !SEGMENT_CONTROL_KEYS.includes(key))), true);
    } else if (operation.type === "replace_h3_segments") {
        // 方案二：不再校验归属段不可增删重排，画布可完整替换段列表并回写制作稿。
        preserveSegments(operation.segments);
    }
}

import { H3_PARAM_KEYS } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import type { CanvasOperation } from "./project-ops.js";

/**
 * 段级输入锁（segment input lock）。
 *
 * 背景：H3 Clip 的「输入有变化」由画布段 inputOutdated 驱动，而 effectiveTargetInput()
 * 的哈希只取决于 prompt、resolveH3Runtime 参数、referenceBindings、storyboardShots、
 * h3CharacterGroups。后台的制作稿→画布同步、参考图/角色组刷新、共享资产传播、
 * 批量重写投影与编辑后对账都会重写这些字段并把段标脏，即使用户没有逐段修改。
 *
 * 锁定后，段的创作输入在 op 应用咽喉处被冻结：任何 update_h3_segment / 整段替换都不能
 * 改写这些字段，也不能写入 inputOutdated；任务状态与产物字段（status/results/
 * resultStorageKey/runtimeTaskId/选片等）不在冻结集合内，生成与收口照常。
 * 用户显式解锁（patch.inputLocked === false，或 patchDelete 删除 inputLocked）后放行。
 */

/** 非 H3_PARAM_KEYS 覆盖的复合创作字段与输入投影基线。 */
const EXTRA_LOCKED_INPUT_FIELDS = [
    // 提示词 / 分镜
    "prompt",
    "storyboardShots",
    "storyboardDurations",
    "storyboardModeEnabled",
    "storyboardCompositeEnabled",
    "storyboardPromptCues",
    "promptCues",
    "promptCustom",
    "promptSourceHash",
    // 参考绑定 / 角色组 / 造型
    "referenceBindings",
    "referenceOrder",
    "referenceOverrides",
    "referencePromptBaseline",
    "refItems",
    "refs",
    "h3CharacterGroups",
    "authoredOrdinals",
    // 段身份与导演/配音创作设置
    "sourceShotId",
    "title",
    "directorEngine",
    "directorSourceHash",
    "audioReferenceMode",
    "autoVoiceGroupIds",
    "voiceReferenceNotes",
    "voiceOverrides",
    // 输入投影基线（fieldHashes / lookBaselines / styleTemplateDeclared），随输入一起冻结
    "productionClipProjection",
    // 参数分层策略（决定哪些 clip 参数生效）
    "h3ParameterPolicy",
    "h3ParameterOverrides",
] as const;

/** 锁定时禁止写入/删除的全部创作输入字段（H3 运行参数键 + 复合字段，去重）。 */
export const LOCKED_SEGMENT_INPUT_FIELDS: readonly string[] = Array.from(new Set<string>([
    ...(H3_PARAM_KEYS as readonly string[]),
    ...EXTRA_LOCKED_INPUT_FIELDS,
]));

const LOCKED_FIELD_SET = new Set(LOCKED_SEGMENT_INPUT_FIELDS);
const ARCHIVED_SELECTION_FIELDS = ["result", "resultStorageKey", "generationLogId", "historySelectionId", "archivedResultOrigin", "outputConfirmation", "cacheFingerprint", "tailFrameAnchor", "inputOutdated"];
const BOUNDARY_PROJECTION_FIELDS = new Set(["tailFrameContinuation", "motionContextEnabled", "videoContinuation", "productionClipProjection"]);
const ARCHIVE_FROZEN = new Set([...LOCKED_SEGMENT_INPUT_FIELDS, ...ARCHIVED_SELECTION_FIELDS, "videoContinuation", "mode", "subjects", "subjectDefinitions", "inputLocked", "inputLockedAt", "archivedAt"]);
export function archivedSegmentError(id:unknown) { return Object.assign(new Error("段已归档，只读；请先取消归档："+String(id)),{code:"CLIP_ARCHIVED"}); }
export function assertArchivedSegmentEdit(old:Record<string,unknown>,patch:Record<string,unknown>,deleted:unknown=[]) {
    if(old.archived!==true)return;
    const keys=Object.keys(patch).filter(k=>JSON.stringify(patch[k])!==JSON.stringify(old[k]));
    const removals=Array.isArray(deleted)?deleted.filter(k=>Object.hasOwn(old,String(k))):[];
    if(patch.archived===false && keys.every(k=>k==="archived"||k==="archivedAt") && removals.every(k=>k==="archivedAt"))return;
    if(keys.some(k=>k!=="start")||removals.length)throw archivedSegmentError(old.id);
}


export function isSegmentInputLocked(segment: Record<string, unknown> | null | undefined): boolean {
    return Boolean(segment && segment.inputLocked === true);
}

/** 该 patch/patchDelete 是否表达「显式解锁」；解锁 op 可同时携带输入修改，一并放行。 */
export function segmentUnlockRequested(
    patch: Record<string, unknown> | null | undefined,
    patchDelete: readonly unknown[] | undefined,
): boolean {
    if (patch && patch.inputLocked === false) return true;
    return Array.isArray(patchDelete) && patchDelete.some((key) => String(key) === "inputLocked");
}

export type SegmentLockEnforcement = {
    locked: boolean;
    unlocked: boolean;
    /** 被剥离的字段（含 inputOutdated 与 patchDelete 项），供测试与审计。 */
    stripped: string[];
};

/**
 * 就地收敛 update_h3_segment 的 patch / patchDelete。
 *
 * - 目标段未锁：若本 op 是加锁（inputLocked:true），把当前输入确认为基线并清掉历史脏标。
 * - 目标段已锁且未显式解锁：删除全部受保护输入字段与 inputOutdated，只保留运行态/产物/
 *   锁与归档字段；patchDelete 中的受保护键同样移除（防止借删除清空输入）。
 * - 显式解锁：原样放行。
 */
export function enforceSegmentLockOnPatch(
    existing: Record<string, unknown> | null | undefined,
    patch: Record<string, unknown>,
    patchDelete?: unknown[],
    protectArchive = true,
    archivedBoundaryEdit = false,
): SegmentLockEnforcement {
    const stripped: string[] = [];
    if(protectArchive&&existing?.archived===true){
        const unarchive=patch.archived===false;
        // Explicit recovery is a separate operation. Internal projection keeps
        // existing creative and selected-media evidence, including stale state.
        for(const key of Object.keys(patch))if(ARCHIVE_FROZEN.has(key)&&!(unarchive&&key==="archivedAt")&&!(archivedBoundaryEdit&&(BOUNDARY_PROJECTION_FIELDS.has(key)||key==="inputOutdated"&&patch[key]===true))){delete patch[key];stripped.push(key);}
        if(patchDelete)for(let i=patchDelete.length-1;i>=0;i--)if((ARCHIVE_FROZEN.has(String(patchDelete[i]))&&!(unarchive&&patchDelete[i]==="archivedAt"))||patchDelete[i]==="archived")patchDelete.splice(i,1);
        return {locked:true,unlocked:false,stripped};
    }
    const wasLocked = isSegmentInputLocked(existing);
    const unlock = segmentUnlockRequested(patch, patchDelete);

    if (!wasLocked) {
        if (patch.inputLocked === true && patch.inputOutdated !== false) {
            // 加锁即确认当前输入：不允许带着旧的「输入有变化」标记进入锁定态。
            patch.inputOutdated = false;
        }
        return { locked: false, unlocked: false, stripped };
    }

    if (unlock) return { locked: true, unlocked: true, stripped };

    for (const key of Object.keys(patch)) {
        if ((LOCKED_FIELD_SET.has(key) || key === "inputOutdated") && !(archivedBoundaryEdit && (BOUNDARY_PROJECTION_FIELDS.has(key) || key === "inputOutdated" && patch[key] === true))) {
            delete patch[key];
            stripped.push(key);
        }
    }
    if (Array.isArray(patchDelete)) {
        for (let i = patchDelete.length - 1; i >= 0; i -= 1) {
            const key = String(patchDelete[i]);
            if (LOCKED_FIELD_SET.has(key) || key === "inputOutdated") {
                patchDelete.splice(i, 1);
                stripped.push(`delete:${key}`);
            }
        }
    }
    return { locked: true, unlocked: false, stripped };
}

/**
 * update_node 整段替换 / replace_h3_segments 同 ID 合并时的锁与归档保护。
 *
 * 1) 归档段冻结创作输入、选片和既有脏标；整段替换不能恢复归档。
 *    恢复仅通过显式 update_h3_segment 操作。历史重放仍依照当时已提交的字段执行。
 * 2) 旧段已锁时：锁位必须延续——投影/重排构造的新段通常不带 inputLocked，若不补回，
 *    一次整段替换就会让锁失效；随后用旧段的受保护输入字段覆盖新段，运行态/产物字段
 *    仍以新段为准（整段替换通常来自投影，会带上最新状态）。
 * 3) 唯一例外：incoming 显式 inputLocked:false，视为整包通道里的解锁意图，放行本次输入改写。
 */
export function protectLockedSegmentsInReplacement(
    existingSegments: ReadonlyArray<Record<string, unknown>>,
    incomingSegments: Array<Record<string, unknown>>,
    protectArchive = true,
): string[] {
    const byId = new Map<string, Record<string, unknown>>();
    for (const segment of existingSegments) byId.set(String(segment.id || ""), segment);
    const protectedIds: string[] = [];
    for (const incoming of incomingSegments) {
        const old = byId.get(String(incoming.id || ""));
        if (!old) continue;

        for (const key of ["archived", "archivedAt"] as const) {
            if (!Object.prototype.hasOwnProperty.call(incoming, key)
                && Object.prototype.hasOwnProperty.call(old, key)) {
                incoming[key] = structuredClone(old[key]);
            }
        }

        if(protectArchive&&old.archived===true){
            for(const key of [...ARCHIVE_FROZEN,"archived","results"])if(Object.hasOwn(old,key))incoming[key]=structuredClone(old[key]);else delete incoming[key];
            protectedIds.push(String(incoming.id||""));
            continue;
        }
        if (!isSegmentInputLocked(old)) continue;
        if (incoming.inputLocked === false) continue; // 显式解锁：本次整包允许改写创作输入

        // 延续锁定态（incoming 省略或显式 true 都收敛为 true），并保留加锁时间。
        incoming.inputLocked = true;
        if (!Object.prototype.hasOwnProperty.call(incoming, "inputLockedAt")
            && Object.prototype.hasOwnProperty.call(old, "inputLockedAt")) {
            incoming.inputLockedAt = structuredClone(old.inputLockedAt);
        }
        for (const key of LOCKED_SEGMENT_INPUT_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(old, key)) {
                incoming[key] = structuredClone(old[key]);
            } else {
                delete incoming[key];
            }
        }
        incoming.inputOutdated = false;
        protectedIds.push(String(incoming.id || ""));
    }
    return protectedIds;
}

/** 从一批画布 op 中收集显式解锁的 `nodeId:segmentId`（测试/审计用）。 */
export function explicitUnlockTargets(operations: readonly CanvasOperation[]): Set<string> {
    const targets = new Set<string>();
    for (const operation of operations) {
        if (!operation || operation.type !== "update_h3_segment") continue;
        const patch = (operation as { patch?: Record<string, unknown> }).patch;
        const patchDelete = (operation as { patchDelete?: unknown[] }).patchDelete;
        if (segmentUnlockRequested(patch, patchDelete)) {
            targets.add(`${String(operation.nodeId || "")}:${String(operation.segmentId || "")}`);
        }
    }
    return targets;
}

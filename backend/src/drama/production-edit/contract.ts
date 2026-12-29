import { directorPatchFields, type EpisodeProductionData, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { applyDirectorSourcePatch } from "@basketikun/canvas-agent/drama/production-validation";

import { directorHash } from "../director.js";
import type { BackendDatabase } from "../../db.js";
import type { CanvasCommit } from "../../canvas/collaboration.js";

export type Op<K extends ProductionOperation["type"]> = Extract<ProductionOperation, { type: K }>;

/**
 * Bound once per edit (including a rollback-only preview), never shared across owners.
 * The caller owns the transaction, the candidate clone and the post-commit broadcast.
 * Resolve canvas state lazily: earlier ops in this batch may have changed its revision.
 */
export interface EditContext {
    readonly owner: { kind: "episode" | "canvas"; id: string };
    readonly db: BackendDatabase;
    readonly canvasCommits: CanvasCommit[];
    readonly sourceVersion: number;
    readonly productionRevision: number;
    /** Canvas revision observed before any operations in this production transaction run. */
    readonly canvasRevisionAtStart?: number;
    hasClipHistory(targetId: string): boolean;
    readonly allowMissingSourceEntityCreate: boolean;
    readonly overwriteCompiledPromptTargets?: ReadonlySet<string>;
    readonly sceneRuntime: boolean;
    /** An explicitly supplied final prompt will replace only this Clip's old prose in the same transaction. */
    readonly supersededClipPromptTarget?: string;
    readonly storyboardPromptBase?: Record<string, unknown>;
    canvasId(): string | null | undefined;
    repairClipPromptTarget(draft: EpisodeProductionData, shotId: string): void;
    noteClipPromptWrite(targetId: string, prompt: string, sourceHash: string): void;
    canvasNode(nodeId: string): Record<string, unknown>;
    assertTargetsIdle(kind: "CLIP" | "SCENE", targets: string[]): void;
    assertPlanningTopic(action: string): void;
    planMediaProductionMode(): "prompt_only" | "per_item" | "automatic" | undefined;
    mediaHash(file: string): string;
}

export function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

export function patchDirectorSource(director: NonNullable<EpisodeProductionData["director"]>, entity: keyof typeof directorPatchFields, id: string | undefined, patch: Record<string, unknown>, allowMissingSourceEntityCreate = true) {
    // 结构契约（文戏五轨/武戏七层，见 shot-agent-structure.ts）是写作质量约定，不是编辑门禁：
    // agent 实际 MCP 入口从未触发强制校验，存量镜普遍缺结构字段，强制会堵死全部返修。
    // 新写镜头仍应齐备五轨/七层，纯函数可供前端或检查器按需调用。
    applyDirectorSourcePatch(director, entity, id, patch, { allowCreate: allowMissingSourceEntityCreate });
}

/** Content edits revoke execution; projection decides which artifacts are still current. */
export function refreshSource(director: DirectorProduction) {
    director.sourceHash = directorHash(director.source);
    director.executionAuthorized = false;
}

/** Structural changes invalidate all outputs and rebase the current work cursor. */
export function invalidateStructure(director: DirectorProduction) {
    refreshSource(director);
    director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
}

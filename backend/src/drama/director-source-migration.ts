import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
    canonicalProduction,
    type EpisodeProductionData,
} from "@basketikun/canvas-agent/drama/production-contract";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { record } from "./production-edit/contract.js";
import { rows as clipRows } from "./clip-storyboard.js";

/** Stored raw production row + related canvas state, captured inside a migration transaction. */
export type DirectorStorageSnapshot = {
    productionFence?: string;
    canvasFence?: string | null;
    production: {
        revision: number;
        draftJson: string;
        publishedJson: string | null;
        publishedVersion: number;
        updatedAt: string;
        archivedAt: string | null;
    };
    canvas: null | { projectId: string; revision: number; project: Record<string, unknown> };
    layoutPlan: string | null;
    /** Episode prompt-state rows touched by source invalidation during migration. */
    promptStates?: Array<Record<string, unknown>>;
};

export type DirectorStorageMigrationJournal = {
    operationId: string;
    ownerKind: "episode" | "canvas";
    ownerId: string;
    mode: "dedupe_mirror" | "legacy_to_v2_source";
    sourceRevision: number;
    resultRevision: number;
    canvasId: string | null;
    canvasRevision: number | null;
    resultCanvasRevision: number | null;
    before: DirectorStorageSnapshot;
    after: DirectorStorageSnapshot;
    status: "applied" | "rolled_back";
};

type PathToken = string | number;
export type JsonChange = {
    path: string;
    tokens: PathToken[];
    kind: "added" | "removed" | "changed";
    before: unknown;
    after: unknown;
};

const tokensToString = (tokens: PathToken[]) => tokens.map((token, index) =>
    typeof token === "number" ? `[${token}]` : `${index ? "." : ""}${token}`).join("");
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

function walkChanges(before: unknown, after: unknown, tokens: PathToken[], result: JsonChange[]) {
    if (Object.is(before, after)) return;
    if (Array.isArray(before) && Array.isArray(after)) {
        if (before.length !== after.length) {
            result.push({ path: tokensToString(tokens), tokens, kind: "changed", before, after });
            return;
        }
        before.forEach((value, index) => walkChanges(value, after[index], [...tokens, index], result));
        return;
    }
    if (isPlainObject(before) && isPlainObject(after)) {
        const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
        for (const key of keys) {
            if (!Object.hasOwn(before, key)) result.push({ path: tokensToString([...tokens, key]), tokens: [...tokens, key], kind: "added", before: undefined, after: after[key] });
            else if (!Object.hasOwn(after, key)) result.push({ path: tokensToString([...tokens, key]), tokens: [...tokens, key], kind: "removed", before: before[key], after: undefined });
            else walkChanges(before[key], after[key], [...tokens, key], result);
        }
        return;
    }
    result.push({ path: tokensToString(tokens), tokens, kind: "changed", before, after });
}

/** Leaf/array-structural diff between two JSON documents (missing keys carry `undefined`). */
export function diffJsonDocuments(before: unknown, after: unknown): JsonChange[] {
    const changes: JsonChange[] = [];
    walkChanges(before, after, [], changes);
    return changes;
}

function valueAt(source: unknown, tokens: PathToken[]): { exists: boolean; value: unknown } {
    let current: unknown = source;
    for (const token of tokens) {
        if (current === null || current === undefined || typeof current !== "object") return { exists: false, value: undefined };
        if (typeof token === "number") {
            if (!Array.isArray(current) || token >= current.length) return { exists: false, value: undefined };
            current = current[token];
        } else {
            if (Array.isArray(current) || !Object.hasOwn(current, token)) return { exists: false, value: undefined };
            current = (current as Record<string, unknown>)[token];
        }
    }
    return { exists: true, value: current };
}

function assignAt(target: unknown, tokens: PathToken[], value: unknown, exists: boolean) {
    if (!tokens.length) return;
    let parent: any = target;
    for (let index = 0; index < tokens.length - 1; index++) {
        const token = tokens[index];
        if (!parent || typeof parent !== "object") return;
        const next = tokens[index + 1];
        if (parent[token] === undefined || parent[token] === null) parent[token] = typeof next === "number" ? [] : {};
        parent = parent[token];
    }
    const last = tokens[tokens.length - 1];
    if (exists) parent[last] = structuredClone(value);
    else if (typeof last === "number" && Array.isArray(parent)) parent.splice(last, 1);
    else delete parent[last];
}

export type RecoveryConflict = { path: string; baseline: unknown; migrated: unknown; current: unknown };
export type RecoveryPlan = {
    recoveryCopy: unknown;
    restoredPaths: string[];
    keptPaths: string[];
    conflicts: RecoveryConflict[];
};

/**
 * Build a comparable recovery copy from baseline/migrated/current snapshots without
 * touching the live row. A migration change is reverted in the copy only when the
 * current value still equals what the migration left; anything edited afterwards is
 * kept and reported as a conflict for explicit review.
 */
export function planConflictAwareRecovery(input: { baseline: unknown; migrated: unknown; current: unknown }): RecoveryPlan {
    let copy: unknown = structuredClone(input.current ?? null);
    const restoredPaths: string[] = [];
    const keptPaths: string[] = [];
    const conflicts: RecoveryConflict[] = [];
    for (const change of diffJsonDocuments(input.baseline, input.migrated)) {
        const migrated = valueAt(input.migrated, change.tokens);
        const current = valueAt(input.current, change.tokens);
        if (!isDeepStrictEqual(current, migrated)) {
            conflicts.push({
                path: change.path,
                baseline: valueAt(input.baseline, change.tokens).value,
                migrated: migrated.value,
                current: current.value,
            });
            keptPaths.push(change.path);
            continue;
        }
        const baseline = valueAt(input.baseline, change.tokens);
        if (!change.tokens.length) copy = baseline.exists ? structuredClone(baseline.value) : null;
        else assignAt(copy, change.tokens, baseline.value, baseline.exists);
        restoredPaths.push(change.path);
    }
    return { recoveryCopy: copy, restoredPaths, keptPaths, conflicts };
}

export type DirectorStorageSegmentReadback = {
    segmentId: string;
    shotIds: string[];
    durationSeconds: number;
    clipGroupId: string | null;
    nodeId: string | null;
    canvasSegmentId: string | null;
    canvasBound: boolean;
    promptChars: number | null;
    promptSha256: string | null;
    referenceIds: string[];
    referenceMediaKeys: string[];
    selectedVideoStorageKey: string | null;
    inputOutdated: boolean | null;
    issues: string[];
};

export type DirectorStorageReadback = {
    episodeId: string;
    revision: number;
    format: string;
    draftMirrorFields: string[];
    publishedMirrorFields: string[];
    segments: DirectorStorageSegmentReadback[];
    issues: string[];
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function canvasClipIndex(canvas: Record<string, unknown> | null | undefined) {
    const byTarget = new Map<string, { nodeId: string; segmentId: string; clip: Record<string, any> }>();
    const duplicates = new Set<string>();
    for (const node of ((canvas?.nodes as Array<Record<string, any>> | undefined) || [])) {
        for (const clip of clipRows(record(node.metadata).segments)) {
            const targetId = String(record(clip.productionClipProjection).targetId || "");
            if (!targetId) continue;
            if (byTarget.has(targetId)) duplicates.add(targetId);
            else byTarget.set(targetId, { nodeId: String(node.id || ""), segmentId: String(clip.id || ""), clip });
        }
    }
    return { byTarget, duplicates };
}

function selectedVideoKey(clip: Record<string, any> | undefined): string | null {
    const key = clip?.resultStorageKey || selectedH3Take(clip)?.storageKey;
    return key ? String(key) : null;
}

/**
 * Per-segment readback after a migration: source segment → projected Clip group →
 * canvas H3 Clip. Reports missing/duplicate bindings instead of assuming success.
 */
export function buildDirectorStorageReadback(input: {
    episodeId: string;
    revision: number;
    format: string;
    draftMirrorFields: string[];
    publishedMirrorFields: string[];
    draft: EpisodeProductionData;
    canvas: Record<string, unknown> | null;
}): DirectorStorageReadback {
    const { draft, canvas } = input;
    const source = record(draft.director?.source);
    const fps = Number(source.fps_num || 24) / Number(source.fps_den || 1) || 24;
    const shotById = new Map(clipRows(source.shots).map(shot => [String(shot.id || ""), shot]));
    const groupsById = new Map((Array.isArray(draft.clipGroups) ? draft.clipGroups : []).map(group => [String(group.id), group]));
    const clips = canvasClipIndex(canvas);
    const issues: string[] = [];
    if (input.format !== "unified") issues.push(`STORAGE_FORMAT_NOT_UNIFIED: ${input.format}`);
    if (input.draftMirrorFields.length) issues.push(`DRAFT_MIRROR_PRESENT: ${input.draftMirrorFields.join(",")}`);
    if (input.publishedMirrorFields.length) issues.push(`PUBLISHED_MIRROR_PRESENT: ${input.publishedMirrorFields.join(",")}`);
    for (const targetId of clips.duplicates) issues.push(`CLIP_TARGET_DUPLICATE: ${targetId}`);

    const segments: DirectorStorageSegmentReadback[] = clipRows(source.segments).map(segment => {
        const segmentId = String(segment.id || "");
        const shotIds = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String);
        const durationFrames = shotIds.reduce((sum, shotId) => sum + Number(shotById.get(shotId)?.duration_frames || 0), 0);
        const group = groupsById.get(segmentId) || null;
        const clipEntry = clips.byTarget.get(segmentId) || null;
        const clip = clipEntry?.clip;
        const segmentIssues: string[] = [];
        if (!group) segmentIssues.push(`CLIP_GROUP_MISSING: ${segmentId}`);
        else if (!group.nodeId || !group.segmentId) segmentIssues.push(`CLIP_GROUP_UNBOUND: ${segmentId}`);
        if (!clipEntry) segmentIssues.push(`CANVAS_CLIP_MISSING: ${segmentId}`);
        else {
            if (group && group.nodeId && String(group.nodeId) !== clipEntry.nodeId) segmentIssues.push(`CLIP_NODE_MISMATCH: ${segmentId}`);
            if (group && group.segmentId && String(group.segmentId) !== clipEntry.segmentId) segmentIssues.push(`CLIP_SEGMENT_MISMATCH: ${segmentId}`);
        }
        const prompt = typeof clip?.prompt === "string" ? clip.prompt : "";
        const bindings = clipRows(clip?.referenceBindings);
        const selectedVideoStorageKey = selectedVideoKey(clip);
        issues.push(...segmentIssues);
        return {
            segmentId, shotIds, durationSeconds: durationFrames / fps,
            clipGroupId: group ? String(group.id) : null,
            nodeId: clipEntry?.nodeId ?? (group?.nodeId ? String(group.nodeId) : null),
            canvasSegmentId: clipEntry?.segmentId ?? (group?.segmentId ? String(group.segmentId) : null),
            canvasBound: Boolean(clipEntry && (!group?.nodeId || String(group.nodeId) === clipEntry.nodeId) && (!group?.segmentId || String(group.segmentId) === clipEntry.segmentId)),
            promptChars: clip ? prompt.length : null,
            promptSha256: clip ? sha256(prompt) : null,
            referenceIds: bindings.map(binding => String(binding?.id || "")),
            referenceMediaKeys: bindings.map(binding => String(binding?.storageKey || "")),
            selectedVideoStorageKey,
            inputOutdated: typeof clip?.inputOutdated === "boolean" ? clip.inputOutdated : null,
            issues: segmentIssues,
        };
    });
    return {
        episodeId: input.episodeId, revision: input.revision, format: input.format,
        draftMirrorFields: input.draftMirrorFields, publishedMirrorFields: input.publishedMirrorFields,
        segments, issues,
    };
}

/**
 * Refuse a migration commit that silently drops a formal Clip, rewrites its authored
 * prompt, changes selected video, or changes reference identity. Called inside the
 * migration transaction before COMMIT; any issue rolls the whole migration back.
 */
export function migrationCanvasPreservationIssues(beforeCanvas: Record<string, unknown> | null, afterCanvas: Record<string, unknown> | null): string[] {
    const beforeIndex = canvasClipIndex(beforeCanvas), afterIndex = canvasClipIndex(afterCanvas);
    const issues = [...new Set([...beforeIndex.duplicates, ...afterIndex.duplicates])]
        .map(targetId => `CLIP_TARGET_DUPLICATE: ${targetId}`);
    const before = beforeIndex.byTarget, after = afterIndex.byTarget;
    for (const [targetId, prior] of before) {
        const next = after.get(targetId);
        if (!next) { issues.push(`CLIP_LOST: ${targetId}`); continue; }
        const beforePrompt = typeof prior.clip.prompt === "string" ? prior.clip.prompt : "";
        const afterPrompt = typeof next.clip.prompt === "string" ? next.clip.prompt : "";
        if (beforePrompt !== afterPrompt) issues.push(`CLIP_PROMPT_CHANGED: ${targetId}`);
        if (prior.nodeId !== next.nodeId || prior.segmentId !== next.segmentId) issues.push(`CLIP_LOCATION_CHANGED: ${targetId}`);
        if (selectedVideoKey(prior.clip) !== selectedVideoKey(next.clip)
            || (prior.clip.generationLogId ?? null) !== (next.clip.generationLogId ?? null)
            || (selectedH3Take(prior.clip)?.generationLogId ?? null) !== (selectedH3Take(next.clip)?.generationLogId ?? null)) issues.push(`CLIP_SELECTED_VIDEO_CHANGED: ${targetId}`);
        const identity = (clip: Record<string, any>) => ({
            order: Array.isArray(clip.referenceOrder) ? clip.referenceOrder.map(String) : null,
            bindings: clipRows(clip.referenceBindings).map(binding => ({
                id: String(binding?.id || ""), storageKey: String(binding?.storageKey || ""), enabled: binding?.enabled !== false,
            })),
        });
        if (canonicalProduction(identity(prior.clip)) !== canonicalProduction(identity(next.clip))) issues.push(`CLIP_REFERENCES_CHANGED: ${targetId}`);
    }
    return issues;
}

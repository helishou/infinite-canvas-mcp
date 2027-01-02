import {
    canonicalProduction,
    episodeProductionHistoryDataSchema,
    isSubjectPromptAssembly,
    type EpisodeProductionData,
} from "@basketikun/canvas-agent/drama/production-contract";
import { projectDirector } from "./director.js";
import { rows as clipRows } from "./clip-storyboard.js";
import { record } from "./production-edit/contract.js";

/** Legacy storyboard mirrors derived from the authored source and never persisted by current writes. */
export const DIRECTOR_MIRROR_FIELDS = ["scenes", "shots", "clipGroups"] as const;

export type DirectorSourceV2Failure = {
    field: "source.version" | "prompt_assembly.version" | "ledger.contract_version";
    expected: 2;
    actual: unknown;
};

/**
 * Why a stored draft is not Subject Prompt Assembly v2. Mirrors isSubjectPromptAssembly:
 * the three strict numeric checks are the only admission gates for the v2 repair path.
 */
export function directorSourceV2Failures(source: unknown): DirectorSourceV2Failure[] {
    const row = record(source);
    const failures: DirectorSourceV2Failure[] = [];
    if (row.version !== 2) failures.push({ field: "source.version", expected: 2, actual: row.version ?? null });
    const assembly = record(row.prompt_assembly);
    if (assembly.version !== 2) failures.push({ field: "prompt_assembly.version", expected: 2, actual: assembly.version ?? null });
    const ledger = record(row.ledger);
    if (ledger.contract_version !== 2) failures.push({ field: "ledger.contract_version", expected: 2, actual: ledger.contract_version ?? null });
    return failures;
}

export function directorMirrorFields(container: unknown): string[] {
    const row = record(container);
    return DIRECTOR_MIRROR_FIELDS.filter(field => Object.hasOwn(row, field));
}

export type DirectorStorageFormat = "unified" | "mixed" | "legacy" | "none";
export type DirectorStorageAction = "none" | "deduplicate_mirror" | "prepare_v2_source" | "skip";
export type DirectorStorageDisposition = "already_unified" | "ready_to_dedupe" | "blocked" | "needs_prepared_v2_source" | "no_director";

export type DirectorStorageClassification = {
    format: DirectorStorageFormat;
    action: DirectorStorageAction;
    draftMirrorFields: string[];
    publishedMirrorFields: string[];
    draftSourceFailures: DirectorSourceV2Failure[];
    publishedFormatStatus?: "legacy-maintenance-required";
};

/**
 * Classify one stored production row exactly as `fromRow` computes `storageFormat`:
 * both draft and published snapshots must be v2 (or absent/legacy-published) and
 * mirror-free to count as unified. A v2 draft alone is not enough — the old CLI
 * report ignored the published side and mislabelled mixed rows as single-source.
 */
export function classifyDirectorStorageRow(draftRaw: unknown, publishedRaw: unknown): DirectorStorageClassification {
    const draft = record(draftRaw);
    const published = publishedRaw && typeof publishedRaw === "object" ? record(publishedRaw) : null;
    const publishedMirrorFields = published ? directorMirrorFields(published) : [];
    if (!draft.director) {
        return { format: "none", action: "skip", draftMirrorFields: [], publishedMirrorFields, draftSourceFailures: [] };
    }
    const draftMirrorFields = directorMirrorFields(draft);
    const draftSource = record(record(draft.director).source);
    if (!isSubjectPromptAssembly(draftSource)) {
        return {
            format: "legacy", action: "prepare_v2_source", draftMirrorFields, publishedMirrorFields,
            draftSourceFailures: directorSourceV2Failures(draftSource),
        };
    }
    const publishedDirector = published?.director ? record(published.director) : null;
    const publishedIsV2 = Boolean(publishedDirector && isSubjectPromptAssembly(record(publishedDirector.source)));
    const draftSourceOnly = draftMirrorFields.length === 0;
    const publishedSourceOnly = !publishedIsV2 || publishedMirrorFields.length === 0;
    const unified = draftSourceOnly && publishedSourceOnly;
    return {
        format: unified ? "unified" : "mixed",
        action: unified ? "none" : "deduplicate_mirror",
        draftMirrorFields, publishedMirrorFields, draftSourceFailures: [],
        ...(publishedDirector && !publishedIsV2 ? { publishedFormatStatus: "legacy-maintenance-required" as const } : {}),
    };
}

export type MirrorDifference = {
    side: string;
    field: typeof DIRECTOR_MIRROR_FIELDS[number];
    id?: string;
    key?: string;
    kind: "row_count_mismatch" | "mirror_only_row" | "mirror_only_key" | "value_mismatch" | "projection_only_key";
    detail: string;
    mirrorValue?: unknown;
    projectedValue?: unknown;
};

const excerpt = (value: unknown): unknown => {
    if (typeof value === "string") return value.length > 160 ? `${value.slice(0, 160)}…` : value;
    if (value === undefined) return undefined;
    const text = JSON.stringify(value);
    return text && text.length > 160 ? `${text.slice(0, 160)}…` : value;
};

/**
 * Compare a stored snapshot's legacy mirror against the projection derived from its
 * authored source. Only differences that would LOSE information block dedupe:
 *   - mirror-only row / row count mismatch / mirror-only key → data loss
 *   - same key with a different value → real conflict
 *   - projection-only key → newly derived field, allowed (never blocks migration)
 */
export function compareStoredMirror(label: string, value: EpisodeProductionData): { blockers: string[]; differences: MirrorDifference[] } {
    const blockers: string[] = [];
    const differences: MirrorDifference[] = [];
    if (!value?.director || !isSubjectPromptAssembly(record(value.director.source))) {
        blockers.push(`${label}: source format is missing or not v2`);
        return { blockers, differences };
    }
    const projected = structuredClone(value);
    projectDirector(projected, false);
    const comparable = (data: EpisodeProductionData) => ({
        scenes: (Array.isArray(data.scenes) ? data.scenes : []).map(({ id, heading, location, timeOfDay, blocks }: any) => ({ id, heading, location, timeOfDay, blocks })),
        shots: (Array.isArray(data.shots) ? data.shots : []).map(({ id, sceneId, title, duration, visual, camera, openingState, endingState, sound, assetNodeIds, keyframePolicy }: any) => ({ id, sceneId, title, duration, visual, camera, openingState, endingState, sound, assetNodeIds, keyframePolicy })),
        clipGroups: (Array.isArray(data.clipGroups) ? data.clipGroups : []).map(({ id, shotIds }: any) => ({ id, shotIds })),
    });
    const storedView = comparable(value), projectedView = comparable(projected);
    for (const field of DIRECTOR_MIRROR_FIELDS) {
        const storedRows = storedView[field] as Array<Record<string, any>>;
        const projectedRows = projectedView[field] as Array<Record<string, any>>;
        const keyOf = (row: Record<string, any>) => String(row?.id ?? "");
        const projectedById = new Map(projectedRows.map(row => [keyOf(row), row]));
        if (storedRows.length !== projectedRows.length) {
            const detail = `${label}: stored ${field} mirror has ${storedRows.length} rows, projection has ${projectedRows.length}`;
            blockers.push(detail);
            differences.push({ side: label, field, kind: "row_count_mismatch", detail });
            continue;
        }
        for (const storedRow of storedRows) {
            const projectedRow = projectedById.get(keyOf(storedRow));
            if (!projectedRow) {
                const detail = `${label}: stored ${field} mirror contains ${keyOf(storedRow)} which the projection does not produce`;
                blockers.push(detail);
                differences.push({ side: label, field, id: keyOf(storedRow), kind: "mirror_only_row", detail });
                continue;
            }
            for (const [key, storedValue] of Object.entries(storedRow)) {
                if (!Object.hasOwn(projectedRow, key)) {
                    const detail = `${label}: stored ${field}.${keyOf(storedRow)}.${key} exists only in the mirror; dropping it would lose data`;
                    blockers.push(detail);
                    differences.push({ side: label, field, id: keyOf(storedRow), key, kind: "mirror_only_key", detail, mirrorValue: excerpt(storedValue) });
                    continue;
                }
                if (canonicalProduction(storedValue) !== canonicalProduction(projectedRow[key])) {
                    const detail = `${label}: stored ${field}.${keyOf(storedRow)}.${key} disagrees with the source projection`;
                    blockers.push(detail);
                    differences.push({ side: label, field, id: keyOf(storedRow), key, kind: "value_mismatch", detail, mirrorValue: excerpt(storedValue), projectedValue: excerpt(projectedRow[key]) });
                }
            }
            for (const key of Object.keys(projectedRow)) {
                if (!Object.hasOwn(storedRow, key)) differences.push({ side: label, field, id: keyOf(storedRow), key, kind: "projection_only_key", detail: `${label}: projection derives ${field}.${keyOf(storedRow)}.${key}; the mirror does not store it (allowed)` });
            }
        }
    }
    return { blockers, differences };
}

export type SegmentAssociation = {
    targetId: string;
    status: "resolved" | "missing" | "ambiguous";
    matches: Array<{ nodeId: string; segmentId: string }>;
};

export type SingleSourceLookup = {
    resolveSegment(targetId: string): SegmentAssociation;
    getCanvasNode(canvasId: string, nodeId: string): Record<string, any> | undefined;
    getTask(taskId: string): Record<string, any> | null | undefined;
    getGenerationLog(logId: string): Record<string, any> | null | undefined;
};

/**
 * Full migration blockers for a unified-storage row: mirror information loss/conflicts
 * on draft and published plus canvas association and selected-result provenance.
 * Shared by `inspectSingleSourceStorage` (service) and the read-only maintenance report,
 * so the rehearsal can never disagree with the real migration gate.
 */
export function singleSourceStorageBlockers(input: {
    episodeId: string;
    canvasId: string | null;
    draft: EpisodeProductionData;
    published: EpisodeProductionData | null;
    lookup: SingleSourceLookup;
}): string[] {
    const blockers: string[] = [];
    const { canvasId, lookup } = input;
    const compareSnapshot = (label: string, value: EpisodeProductionData | null) => {
        if (!value?.director || !isSubjectPromptAssembly(record(value.director.source))) {
            blockers.push(`${label}: source format is missing or not v2`);
            return;
        }
        blockers.push(...compareStoredMirror(label, value).blockers);
        for (const group of (Array.isArray(value.clipGroups) ? value.clipGroups : [])) {
            const association = lookup.resolveSegment(String(group.id));
            if (association.status !== "resolved") {
                blockers.push(`${label}: Canvas association for Segment ${group.id} is ${association.status}`);
                continue;
            }
            const [{ nodeId, segmentId }] = association.matches;
            if (group.nodeId && nodeId !== group.nodeId || group.segmentId && segmentId !== group.segmentId) {
                blockers.push(`${label}: Canvas association for Segment ${group.id} differs from stored mirror`);
            }
            const node = canvasId ? lookup.getCanvasNode(canvasId, nodeId) : undefined;
            const clip = clipRows(record(node?.metadata).segments).find(item => String(item.id || "") === segmentId);
            const origin = record(clip?.archivedResultOrigin), hasResultIdentity = Boolean(origin.generationLogId || origin.taskId || origin.sourceHash);
            if (hasResultIdentity) {
                if (!origin.generationLogId || !origin.taskId || !origin.sourceHash) {
                    blockers.push(`${label}: selected result identity for Segment ${group.id} is incomplete`);
                } else {
                    const task = lookup.getTask(String(origin.taskId)), log = lookup.getGenerationLog(String(origin.generationLogId));
                    if (!task || task.status !== "succeeded" || task.projectId !== canvasId || task.nodeId !== nodeId || task.segmentId !== segmentId
                        || !log || log.status !== "success" || log.nodeId !== nodeId || log.segmentId !== segmentId || log.runtimeTaskId !== task.id) {
                        blockers.push(`${label}: selected result for Segment ${group.id} does not match a successful task and generation log`);
                    }
                }
            }
        }
    };
    compareSnapshot("draft", input.draft);
    if (input.published?.director && isSubjectPromptAssembly(record(input.published.director.source))) compareSnapshot("published", input.published);
    return blockers;
}

/** Rebuild the in-memory view `fromRow` hands to `inspectSingleSourceStorage` without touching storage. */
export function inspectionViewOf(raw: unknown, parsed: EpisodeProductionData): EpisodeProductionData {
    const value = structuredClone(parsed);
    const v2 = Boolean(value.director && isSubjectPromptAssembly(record(value.director.source)));
    if (v2 && directorMirrorFields(raw).length === 0) projectDirector(value, false);
    return value;
}

/** Parse a stored production snapshot for inspection; schema errors surface as a blocker instead of crashing the report. */
export function parseStoredSnapshot(raw: unknown): { value: EpisodeProductionData | null; error: string | null } {
    if (!raw || typeof raw !== "object") return { value: null, error: null };
    try {
        return { value: episodeProductionHistoryDataSchema.parse(raw) as EpisodeProductionData, error: null };
    } catch (error) {
        return { value: null, error: error instanceof Error ? error.message : String(error) };
    }
}

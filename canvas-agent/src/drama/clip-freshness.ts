import { compilationArtifactFreshness } from "./compilation-scope.js";
import type { DirectorProduction } from "./production-contract.js";

/**
 * Why a Clip on the canvas can no longer produce: the compiled H3 artifact that
 * authored it is gone, changed, or has never been applied to the Clip row.
 * `artifact_stale` also covers a changed compiler/runtime or a changed scoped input.
 */
export type ClipPromptStaleReason = "artifact_missing" | "artifact_stale" | "clip_not_applied";

export type ClipPromptFreshness =
    | { state: "compiled_current"; artifactId: string; promptHash: string }
    | { state: "compiled_stale"; staleReason: ClipPromptStaleReason; artifactId?: string; artifactStatus?: string };

const identity = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * Clip freshness is derived from the identity the Clip recorded when the compiled
 * artifact was applied (`productionClipProjection.artifactId/promptHash`), never
 * from the Clip prompt text: the post-compile English translation rewrites that
 * text without producing a new artifact, so text comparison would false-positive.
 *
 * A Clip that never recorded an artifact identity falls back to "the artifact is
 * current", which keeps legacy Clips usable; missing or stale artifacts still block.
 */
export function clipPromptFreshness(director: DirectorProduction | undefined, input: { segmentId: string; projection?: unknown }): ClipPromptFreshness {
    const artifact = director?.artifacts?.find(item => item.kind === "h3" && item.targetId === input.segmentId);
    if (!director || !artifact) return { state: "compiled_stale", staleReason: "artifact_missing" };
    if (artifact.status !== "ready") return { state: "compiled_stale", staleReason: "artifact_stale", artifactId: artifact.id, artifactStatus: artifact.status };
    if (!compilationArtifactFreshness(director, artifact).current) return { state: "compiled_stale", staleReason: "artifact_stale", artifactId: artifact.id, artifactStatus: artifact.status };
    const projection = identity(input.projection);
    const projectedArtifactId = String(projection.artifactId || "");
    const projectedPromptHash = String(projection.promptHash || "");
    if (projectedArtifactId && projectedArtifactId !== artifact.id) return { state: "compiled_stale", staleReason: "clip_not_applied", artifactId: artifact.id };
    if (projectedPromptHash && projectedPromptHash !== artifact.sha256) return { state: "compiled_stale", staleReason: "clip_not_applied", artifactId: artifact.id };
    return { state: "compiled_current", artifactId: artifact.id, promptHash: artifact.sha256 };
}

/** Compare selected take receipts with the saved cut; input changes never imply that
 * the current selection needs recomposition. Unknown history is not an exact match. */
export type SelectedClipProvenanceSummary = {
    state: "local_verified" | "inherited_verified" | "adopted_verified" | "recoverable" | "unverified" | "rejected";
    reason?: string; eligible: boolean;
    inherited?: {sourceEpisodeId:string;sourceProjectId:string;sourceNodeId:string;sourceSegmentId:string;sourceTargetId:string;sourceVersion:number;sourceTaskId:string;sha256:string;operationId:string};
};
export function inheritedSelectionMatches(archived: unknown, current: SelectedClipProvenanceSummary | undefined) {
    const saved = identity(archived), actual = current?.inherited;
    if (!Object.keys(saved).length) return !actual;
    if (!actual || current?.state !== "inherited_verified" || !current.eligible) return false;
    return (["sourceEpisodeId","sourceProjectId","sourceNodeId","sourceSegmentId","sourceTargetId","sourceVersion","sourceTaskId","sha256","operationId"] as const).every(field => saved[field] === actual[field]);
}
export function episodeFinalInputSummary(finalValue: unknown, selected: readonly {
    targetId: string; nodeId?: string | null; segmentId?: string | null;
    storageKey?: string | null; generationLogId?: unknown; takeVersion?: number; takeSha256?: string; inputOutdated?: boolean; duration?: number; actualDuration?: number; provenance?: SelectedClipProvenanceSummary;
}[]) {
    const final = identity(finalValue), manifest = identity(final.clipManifest);
    const archived = Array.isArray(manifest.clips) && manifest.version === 1 ? manifest.clips.map(identity) : null;
    const outdated = selected.filter(row => row.storageKey && row.inputOutdated === true).length;
    const selectedCount = selected.filter(row => row.storageKey).length;
    const hasFinal = Boolean(final.storageKey);
    const exact = hasFinal && !!archived && archived.length > 0 && archived.length === selected.length
        && new Set(selected.map(row => row.targetId)).size === selected.length
        && selected.every((row, index) => {
            const receipt = archived[index];
            const takeExact = !!row.takeVersion && !!row.takeSha256 && /^[a-f0-9]{64}$/i.test(row.takeSha256)
                && !row.generationLogId && !receipt.generationLogId && row.takeVersion === receipt.takeVersion && row.takeSha256 === receipt.takeSha256;
            const logExact = Boolean(row.generationLogId) && row.generationLogId === receipt.generationLogId;
            return Boolean(row.targetId && row.nodeId && row.segmentId && row.storageKey) && (takeExact || logExact)
                && inheritedSelectionMatches(receipt.inherited,row.provenance)
                && row.targetId === receipt.targetId && row.nodeId === receipt.nodeId && row.segmentId === receipt.segmentId
                && row.storageKey === receipt.storageKey
                && (receipt.duration === row.duration || (row.actualDuration !== undefined && receipt.duration === row.actualDuration));
        });
    return { total: selected.length, selected: selectedCount, outdated, hasFinal,
        assembly: !hasFinal ? "missing" as const : final.stale === true ? "stale" as const : exact ? "selection_matched" as const : "unverified" as const };
}

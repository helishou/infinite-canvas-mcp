import { compilationScopeInput, currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { rows } from "../clip-storyboard.js";
import { clipRefreshScope } from "../clip-refresh.js";

type SyncInput = {
    before: DirectorProduction;
    after: DirectorProduction;
    sceneRuntime: boolean;
    shotProjectionIds?: ReadonlySet<string>;
    referencePolicyTargetIds: readonly string[];
    overwriteCompiledPromptTargets?: ReadonlySet<string>;
    forceBoundaryTargets: ReadonlySet<string>;
    measure<T>(name: string, action: () => T): T;
};

/** Only hash segments whose membership or shot data changed, never the entire episode per clip. */
function changedSegments({ before, after }: SyncInput) {
    const beforeShots = new Map(rows(before.source.shots).map(shot => [String(shot.id), JSON.stringify(shot)]));
    const changed = new Set<string>();
    for (const shot of rows(after.source.shots)) {
        if (beforeShots.get(String(shot.id)) !== JSON.stringify(shot)) changed.add(String(shot.id));
    }
    const members = new Map(rows(before.source.segments).map(segment => [String(segment.id), (segment.shot_ids || []).map(String)]));
    return rows(after.source.segments).filter(segment => {
        const prior = members.get(String(segment.id));
        const ids: string[] = (segment.shot_ids || []).map(String);
        return !prior || prior.length !== ids.length || ids.some((id, index) => id !== prior[index] || changed.has(id));
    }).map(segment => String(segment.id));
}

function automaticTargets(input: SyncInput) {
    const { sceneRuntime, overwriteCompiledPromptTargets, after, shotProjectionIds } = input;
    if (sceneRuntime || overwriteCompiledPromptTargets?.size) return [];
    if (shotProjectionIds?.size) return rows(after.source.segments)
        .filter(segment => (segment.shot_ids || []).some((id: string) => shotProjectionIds.has(id)))
        .map(segment => String(segment.id));
    return input.measure("clip_refresh_changed_segments", () => changedSegments(input));
}

/**
 * Plan projection, not execution. A pending v2 clip is waiting for authored input,
 * never permission to create a compilation/media job or to replace a manual prompt.
 */
export function planClipSync(input: SyncInput) {
    const { before, after, forceBoundaryTargets, overwriteCompiledPromptTargets, measure } = input;
    const requested = new Set(input.referencePolicyTargetIds);
    const candidates = new Set([...requested, ...automaticTargets(input)]);
    const locked = new Set(rows(after.source.segments).filter(s => s.locked === true).map(s => String(s.id)));
    const changed = measure("clip_refresh_input_hash_comparison", () => [...candidates].filter(segmentId => {
        if (locked.has(segmentId)) return false;
        try {
            const scope = clipRefreshScope(segmentId);
            const nextHash = compilationScopeInput(after, scope).inputHash;
            // Prefer the stored input identity. Hashing the full prior source is only a fallback.
            const stored = rows(after.artifacts).find(artifact => artifact.kind === "h3"
                && String(artifact.targetId || "") === segmentId && artifact.receipt?.compilationScope?.inputHash);
            const priorHash = stored?.receipt?.compilationScope?.inputHash || compilationScopeInput(before, scope).inputHash;
            if (nextHash !== priorHash) return true;
            return requested.has(segmentId) && !after.artifacts.some(artifact => artifact.kind === "h3"
                && artifact.targetId === segmentId && artifact.status === "ready" && currentCompilationArtifact(after, artifact));
        } catch {
            // Incomplete legacy inputs still need projection; never assume a current hash.
            return true;
        }
    }));
    const targets = input.sceneRuntime && !overwriteCompiledPromptTargets?.size ? undefined
        : new Set([...changed, ...requested, ...(overwriteCompiledPromptTargets || []), ...forceBoundaryTargets]);
    return { targets, pending: new Set(changed.filter(id => !overwriteCompiledPromptTargets?.has(id))) };
}

import { canonicalH3TaskMode } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { directorHash } from "./director.js";
import { segmentExecutionIndex, type SegmentExecutionOwner } from "./segment-execution.js";

const productionModeByH3Mode: Record<string, string> = {
    t2v: "T2VA", i2v: "I2VA", fl2v: "FL2VA", l2v: "L2VA", ref2va: "Ref2VA",
};

export function productionModeFromH3TaskMode(value: unknown) {
    return productionModeByH3Mode[canonicalH3TaskMode(value)];
}

const rows = (value: unknown): Array<Record<string, any>> => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) : [];

/** Only one live, owned physical Clip may supply a Segment's mode. Distinguish
 * duplicate bindings from unbound segments: only the latter can infer a mode. */
export function productionClipModes(nodes: unknown, owner: SegmentExecutionOwner, targetIds?: ReadonlySet<string>) {
    const { byTarget, ambiguous } = segmentExecutionIndex(nodes, owner, { targetIds });
    const modes = new Map<string, string>();
    for (const [id, { clip }] of byTarget) {
        const mode = productionModeFromH3TaskMode(clip.taskMode ?? clip.mode);
        if (mode) modes.set(id, mode);
    }
    return { modes, ambiguous };
}

export function projectClipMode(segment: Record<string, any>, mode: string, forCompilation = false): boolean {
    // Materialization alone must not invalidate a matching source hash.
    if (segment.mode === mode && (segment.mode_lock === mode || !forCompilation && (!segment.mode_lock || segment.mode_lock === true))) return false;
    segment.mode = mode;
    segment.mode_lock = mode;
    segment.mode_selection_reason = "Synchronized from the authoritative H3 Clip taskMode.";
    return true;
}

/** Normal projections never guess a winner. An explicit edit to an ambiguous
 * target fails the canvas transaction, not a subsequent unrelated read. */
export function synchronizeDirectorModesFromH3(director: DirectorProduction, project: Record<string, any>, owner: SegmentExecutionOwner,
    editedTargets?: ReadonlySet<string>) {
    if (!isSubjectPromptAssembly(director.source)) return false;
    const { modes, ambiguous } = productionClipModes(project.nodes, owner, editedTargets);
    let changed = false;
    for (const segment of rows(director.source.segments)) {
        const id = String(segment.id || "");
        if (editedTargets && ambiguous.has(id)) throw new Error(`制作段 ${id} 的 H3 Clip 绑定不唯一，请先核对画布`);
        const mode = modes.get(id);
        if (mode && projectClipMode(segment, mode)) changed = true;
    }
    if (changed) director.sourceHash = directorHash(director.source);
    return changed;
}

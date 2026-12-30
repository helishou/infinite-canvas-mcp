import type { DirectorProduction, ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { rows } from "../clip-storyboard.js";

type Source = DirectorProduction["source"];
const explicitIds = (usage: Record<string, any>) => Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds.map(String) : [];
/** A Subject registry is a catalog of candidates (including future local projections).
 * Only a newly selected Shot picture is a reachability claim; compare the final transaction. */
export function changedSubjectPictureClaims(before: Source | undefined, after: Source, ops: readonly ProductionOperation[]) {
    const claims = new Set<string>(), shotIds = new Set<string>();
    for (const op of ops) {
        if (op.type === "set_segment_scene_reference") for (const shotId of op.shotIds) shotIds.add(shotId);
        if (op.type === "patch_director_source" && op.entity === "shot" && op.id && Object.hasOwn(op.patch, "subject_usages")) shotIds.add(op.id);
        if (op.type === "replace_director_clip_storyboard" || op.type === "replace_director_scene_storyboard") {
            for (const shot of op.shots) if (shot.id && Object.hasOwn(shot, "subject_usages")) shotIds.add(String(shot.id));
        }
    }
    if (shotIds.size) {
        const previous = new Map(rows(before?.shots).filter(s => shotIds.has(s.id)).map(s => [s.id, s]));
        for (const shot of rows(after.shots).filter(s => shotIds.has(s.id))) {
            const prior = new Set(rows(previous.get(shot.id)?.subject_usages).flatMap(explicitIds));
            for (const usage of rows(shot.subject_usages)) for (const id of explicitIds(usage)) if (!prior.has(id)) claims.add(id);
        }
    }
    return claims;
}

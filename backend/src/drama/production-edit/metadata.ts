import { canonicalProduction, type EpisodeProductionData, type ProductionEdit } from "@basketikun/canvas-agent/drama/production-contract";
import type { Op } from "./contract.js";
import { isStoryBeatsOperation, setStoryBeats, type StoryBeatsOperation } from "./source.js";

type MetadataOperation = StoryBeatsOperation | Op<"set_settings">;
// Only administrative settings whose write cannot change media input, target or projection.
// Source music / storyboard mode, aspect ratios and model choices follow the normal path.
const administrative = new Set<keyof EpisodeProductionData["settings"]>([
    "directingRules", "mode", "parallelScenes", "reviewPolicy", "productionStage", "imageQuota", "h3Quota",
]);

export function isolatedMetadataEdit(input: ProductionEdit): MetadataOperation | undefined {
    if (input.ops.length !== 1 || input.adoptions || input.orchestrationIntentHash) return;
    const op = input.ops[0];
    if (isStoryBeatsOperation(op)) return op;
    if (op.type !== "set_settings") return;
    if (Object.hasOwn(op.patch, "directingRules") && input.expectedRevision == null) throw Error("DIRECTING_RULES_REVISION_REQUIRED: save with current expectedRevision");
    const keys = Object.keys(op.patch) as (keyof EpisodeProductionData["settings"])[];
    if (keys.length && keys.every(key => administrative.has(key))) return op;
}

export function withEpisodeMetadata(draft: EpisodeProductionData, op: MetadataOperation): EpisodeProductionData {
    if (isStoryBeatsOperation(op)) {
        if (draft.storyBeats?.hook === op.hook && draft.storyBeats?.cliffhanger === op.cliffhanger) return draft;
        const next = { ...draft }; setStoryBeats(next, op); return next;
    }
    const settings = { ...draft.settings, ...op.patch };
    return canonicalProduction(settings) === canonicalProduction(draft.settings) ? draft : { ...draft, settings };
}

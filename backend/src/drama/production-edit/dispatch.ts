import { type EpisodeProductionData, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { type EditContext, type Op } from "./contract.js";
import * as source from "./source.js";
import * as subjects from "./subjects.js";
import { applySubjectSourceCommand, rejectUnsafeRebind } from "./subject-source.js";
import * as shots from "./shots.js";
import * as scenes from "./scenes.js";
import * as storyboard from "./storyboard.js";
import * as prompt from "./prompt.js";
import * as segments from "./segments.js";
import { applyIdentityPictureSuggestions } from "./identity-picture-suggestions.js";
import * as projection from "./projection.js";

// These operations are validated against live canvas media or publication history by
// the enclosing transaction. Never let them reach a draft-only reducer.
type DraftOperation = Exclude<ProductionOperation, Op<"restore_archived_scene_results" | "select_director_result" | "review_director_asset" | "set_final_cutpoint_review">>;

/** Consecutive source-only changes can share one projection. The next consumer must see it. */
export function defersProjection(op: ProductionOperation) {
    return op.type === "apply_director_identity_picture_suggestions" || op.type === "patch_director_source" || op.type === "set_director_shot_keyframes" || op.type === "set_director_shot_utterances";
}

/** Dispatch only. Each reducer receives the candidate and the specific capabilities it uses. */
export function applyDraftOperation(draft: EpisodeProductionData, op: DraftOperation, ctx: EditContext) {
    switch (op.type) {

        case "initialize_director_from_demand": return source.initializeFromDemand(draft, ctx);
        case "set_episode_story_beats":
        case "set_director_story_beats": return source.setStoryBeats(draft, op);
        case "set_director_brief": return source.setBrief(draft, op, ctx);
        case "set_director_production": return source.replaceProduction(draft, op, ctx);
        case "edit_director_continuity": return source.editContinuity(draft, op);
        case "patch_director_source": return source.patchSourceEntity(draft, op, ctx);
        case "set_director_workflow": return source.setWorkflow(draft, op);

        case "upsert_director_subject": return subjects.upsertSubject(draft, op, ctx);
        case "repair_subject_source_alias_v2":
        case "change_subject_shared_source_v2":
        case "swap_subject_entities_v2": return applySubjectSourceCommand(draft, op, ctx);
        case "repair_director_subject_bindings": return subjects.repairSubjectBindings(draft);
        case "apply_director_identity_picture_suggestions": return applyIdentityPictureSuggestions(draft, op, ctx);
        case "create_manual_director_asset": return subjects.createManualAsset(draft, op, ctx);
        case "delete_director_asset": return subjects.deleteAsset(draft, op);
        case "remove_shared_director_asset": return subjects.removeSharedAsset(draft, op, ctx);
        case "delete_director_subject": return subjects.deleteSubject(draft, op);
        case "bind_director_asset": return subjects.bindAsset(draft, op, ctx);

        case "set_director_shot_keyframes": return shots.setShotKeyframes(draft, op);
        case "set_director_shot_utterances": return shots.setShotUtterances(draft, op);
        case "patch_shot_inputs": return shots.patchShotInputs(draft, op);
        case "update_shot_dialogue": return shots.updateShotDialogue(draft, op);

        case "set_segment_scene_reference": return scenes.setSegmentSceneReference(draft, op, ctx);
        case "set_director_scene_environment": return scenes.setSceneEnvironment(draft, op);
        case "split_director_scene": return scenes.splitScene(draft, op);
        case "reorder_director_scenes": return scenes.reorderDirectorScenes(draft, op);
        case "reorder_director_segments": return segments.reorderDirectorSegments(draft, op);
        case "merge_director_scenes": return scenes.mergeScenes(draft, op);

        case "archive_director_scene": return storyboard.archiveScene(draft, op, ctx);
        case "restore_director_scene": return storyboard.restoreScene(draft, op, ctx);
        case "delete_director_clip": return storyboard.removeClip(draft, op, ctx);
        case "bind_director_segment": return storyboard.bindSegment(draft, op, ctx);
        case "replace_director_clip_storyboard": return storyboard.writeClipStoryboard(draft, op, ctx);
        case "replace_director_scene_storyboard": return storyboard.replaceSceneStoryboard(draft, op, ctx);
        case "rebuild_director_scene_storyboard": return storyboard.rebuildSceneStoryboard(draft, op, ctx);
        case "edit_director_shot": return storyboard.editStoryboardShot(draft, op, ctx);

        case "set_director_clip_prompt": return prompt.writeClipPrompt(draft, op, ctx);
        case "adopt_director_fields": return prompt.adoptFields(draft, op, ctx);
        case "adopt_director_clip_style": return prompt.adoptClipStyle(draft, op, ctx);
        case "reverse_sync_director_prompt": return prompt.reverseSyncPrompt(draft, op, ctx);

        case "repartition_director_clips": return segments.repartitionClips(draft, op, ctx);
        case "set_segment_subject_look":
        case "set_segment_subject_replacement": return segments.changeSegmentSubject(draft, op, ctx);
        case "set_segment_reference_policy": return segments.setSegmentReferencePolicy(draft, op, ctx);
        case "set_director_boundary": return segments.setBoundary(draft, op);
        case "set_director_segment_group": return segments.setSegmentGroup(draft, op, ctx);

        case "upsert_scene": return projection.upsertScene(draft, op, ctx);
        case "delete_scene": return projection.deleteScene(draft, op);
        case "reorder_scenes": return projection.reorderScenes(draft, op);
        case "upsert_script_block":
        case "delete_script_block":
        case "reorder_script_blocks": return projection.editScriptBlocks(draft, op);
        case "upsert_shot": return projection.upsertShot(draft, op, ctx);
        case "delete_shot": return projection.deleteShot(draft, op);
        case "insert_shot": return projection.insertShot(draft, op);
        case "reorder_shots": return projection.reorderShots(draft, op);
        case "set_keyframe": return projection.setKeyframe(draft, op, ctx);
        case "set_clip_group": return projection.setClipGroup(draft, op, ctx);
        case "delete_clip_group": return projection.deleteClipGroup(draft, op);
        case "set_settings": return projection.setSettings(draft, op);
        case "review_keyframe": return projection.reviewKeyframe(draft, op, ctx);

        // Archive is committed on the record; it does not mutate the candidate during preview.
        case "set_archived":
            return;
        case "rebind_director_subject": return rejectUnsafeRebind();
        default:
            return assertNever(op);
    }
}

function assertNever(_op: never): never {
    throw new Error("Unsupported production operation");
}
